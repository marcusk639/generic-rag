import { createHash } from "node:crypto";
import pino from "pino";
import type {
  ComposedSystemPrompt,
  Config,
  RetrievalQuery,
  RetrievalResult,
} from "@rag/core";
import {
  ComplianceError,
  EgressError,
  GenerationIncompleteError,
} from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { NATIVE_SYSTEM_PROMPT } from "@rag/rag";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { buildServer } from "../server.js";
import type { CoreDeps } from "@rag/runtime";

/**
 * Shared harness for the `/ask` and `/ask/stream` characterization tests
 * (`ask-payload.test.ts`, `ask-stream-payload.test.ts`). Real `buildServer`
 * and real `@rag/services`; only the db, retriever and generator are faked.
 *
 * The fixtures are deliberately literal: the tests pin complete payloads, so
 * any change to either wire fails them. The `screen` call pins are coupled to
 * how the question is screened, and change with it.
 */

export const TOKEN = "ask-payload-token-aaaaaaaa";
export const QUESTION = "how do I open a new client";
export const GENERATION_MODEL = "test-generation-model";
export const MIN_DENSE_SIMILARITY = 0.3;
/** Stands in for the random `answerId` in every expectation. */
export const ANSWER_ID = "<answerId>";

export const REVIEW_STATUS = "draft_requires_practitioner_review";
export const DISCLAIMER =
  "Draft — AI-generated and may be inaccurate. Requires review by a qualified practitioner before use.";
export const EMPTY_ANSWER =
  "The available documents do not contain enough information to answer that.";

export const SRC_1 = "11111111-1111-1111-1111-111111111111";
export const SRC_2 = "22222222-2222-2222-2222-222222222222";

const INTAKE_URL = "https://sp.example.test/sites/ops/SOP/Intake.docx";
const MEMO_URL =
  "https://sp.example.test/Clients/Smith Family/2024/onboarding.msg";

const DOC_INTAKE = {
  id: "doc-intake",
  title: "Intake SOP",
  sourceId: SRC_1,
  sourceKind: "sharepoint",
  url: INTAKE_URL,
  hasOriginal: true,
  metadata: {
    title: "Intake SOP",
    url: INTAKE_URL,
    mimeType: "application/msword",
    sizeBytes: 2048,
    createdAt: "2024-01-02T00:00:00Z",
    modifiedAt: "2024-03-05T10:00:00Z",
    // Legacy key from before sensitivity labels: must never be exposed.
    docClass: "A",
    author: "Pat Example",
    path: "SOP/Intake",
  },
  label: { id: "l-open", name: "Open", exposeSourceUrl: true },
};

// A non-URL-exposing label with a client-named URL and PII metadata: the allowlist must strip
// the URL from both carriers and every non-allowlisted key.
const DOC_MEMO = {
  id: "doc-memo",
  title: "Onboarding memo",
  sourceId: SRC_2,
  sourceKind: "outlook",
  url: MEMO_URL,
  hasOriginal: false,
  metadata: {
    title: "Onboarding memo",
    url: MEMO_URL,
    modifiedAt: "not-a-date",
    docClass: "B",
    from: "alice@client.example",
    to: ["bob@corp.example"],
    subject: "Smith 2024 return",
    extra: { driveId: "drive-1" },
  },
  label: { id: "l-internal", name: "Internal", exposeSourceUrl: false },
};

const DOC_FORM = {
  id: "doc-form",
  title: "Form 8879 checklist",
  sourceId: SRC_1,
  sourceKind: "git-markdown",
  metadata: {},
};

const DOC_MISC = {
  id: "doc-misc",
  title: "Holiday schedule",
  sourceId: SRC_1,
  sourceKind: "git-markdown",
  metadata: {},
};

const result = (r: Record<string, unknown>) => r as unknown as RetrievalResult;

const P_INTAKE_1 = result({
  text: "# Intake SOP › Step 1\nOpen the client record.",
  score: 1,
  denseScore: 0.82,
  sparseScore: 0.4,
  keywordCoverage: 0.75,
  document: DOC_INTAKE,
  chunk: {
    id: "chunk-intake-2",
    ordinal: 2,
    headingPath: ["Intake SOP", "Step 1"],
    page: 3,
  },
});
const P_MEMO = result({
  text: "# Onboarding memo\nThe welcome letter is on file.",
  score: 0.7,
  denseScore: 0.64,
  sparseScore: 0.2,
  document: DOC_MEMO,
  chunk: { id: "chunk-memo-0", ordinal: 0, headingPath: [] },
});
const P_INTAKE_2 = result({
  text: "# Intake SOP › Step 2\nFile the welcome letter.",
  score: 0.5,
  denseScore: 0.55,
  sparseScore: 0.1,
  keywordCoverage: 0.5,
  document: DOC_INTAKE,
  chunk: {
    id: "chunk-intake-3",
    ordinal: 3,
    headingPath: ["Intake SOP", "Step 2"],
  },
});
// Below the dense floor, kept by keyword coverage.
const P_FORM = result({
  text: "# Form 8879 checklist\nCollect the signed 8879.",
  score: 0.3,
  denseScore: 0.12,
  sparseScore: 0.3,
  keywordCoverage: 0.6,
  document: DOC_FORM,
  chunk: { id: "chunk-form-0", ordinal: 0, headingPath: ["Checklist"] },
});
// Below the floor with low coverage: dropped even though `sparseScore > 0`.
const P_MISC = result({
  text: "# Holiday schedule\nThe office closes on new year's day.",
  score: 0.2,
  denseScore: 0.1,
  sparseScore: 0.5,
  keywordCoverage: 0.2,
  document: DOC_MISC,
  chunk: { id: "chunk-misc-0", ordinal: 0, headingPath: [] },
});

export const CORPUS = [P_INTAKE_1, P_MEMO, P_INTAKE_2, P_FORM, P_MISC];

/** Every passage under the floor with no keyword signal at all. */
export const BELOW_FLOOR_CORPUS = [
  result({
    text: P_INTAKE_1.text,
    score: 1,
    denseScore: 0.29,
    sparseScore: 0,
    document: DOC_INTAKE,
    chunk: P_INTAKE_1.chunk,
  }),
  result({
    text: P_MEMO.text,
    score: 0.6,
    denseScore: 0.05,
    sparseScore: 0,
    document: DOC_MEMO,
    chunk: P_MEMO.chunk,
  }),
];

/** What survives the relevance floor, in the order the generator sees it. */
export const GENERATED_FROM = [
  "chunk-intake-2",
  "chunk-memo-0",
  "chunk-intake-3",
  "chunk-form-0",
];

export const CITATION_INTAKE = {
  index: 1,
  documentId: "doc-intake",
  title: "Intake SOP",
  url: INTAKE_URL,
  downloadable: true,
  chunkId: "chunk-intake-2",
  chunkIds: ["chunk-intake-2", "chunk-intake-3"],
  score: 1,
  modifiedAt: "2024-03-05",
  sensitivityLabel: "Open",
};
export const CITATION_MEMO = {
  index: 2,
  documentId: "doc-memo",
  title: "Onboarding memo",
  downloadable: false,
  chunkId: "chunk-memo-0",
  chunkIds: ["chunk-memo-0"],
  score: 0.7,
  sensitivityLabel: "Internal",
};
export const CITATION_FORM = {
  index: 3,
  documentId: "doc-form",
  title: "Form 8879 checklist",
  downloadable: false,
  chunkId: "chunk-form-0",
  chunkIds: ["chunk-form-0"],
  score: 0.3,
};

/** The floored retrieval after the metadata allowlist, as it goes on the wire. */
export const SANITIZED_RETRIEVED = [
  {
    text: "# Intake SOP › Step 1\nOpen the client record.",
    score: 1,
    denseScore: 0.82,
    sparseScore: 0.4,
    keywordCoverage: 0.75,
    document: {
      id: "doc-intake",
      title: "Intake SOP",
      sourceId: SRC_1,
      sourceKind: "sharepoint",
      hasOriginal: true,
      metadata: {
        title: "Intake SOP",
        url: INTAKE_URL,
        mimeType: "application/msword",
        sizeBytes: 2048,
        createdAt: "2024-01-02T00:00:00Z",
        modifiedAt: "2024-03-05T10:00:00Z",
      },
      url: INTAKE_URL,
      sensitivityLabel: "Open",
    },
    chunk: {
      id: "chunk-intake-2",
      ordinal: 2,
      headingPath: ["Intake SOP", "Step 1"],
      page: 3,
    },
  },
  {
    text: "# Onboarding memo\nThe welcome letter is on file.",
    score: 0.7,
    denseScore: 0.64,
    sparseScore: 0.2,
    document: {
      id: "doc-memo",
      title: "Onboarding memo",
      sourceId: SRC_2,
      sourceKind: "outlook",
      hasOriginal: false,
      metadata: {
        title: "Onboarding memo",
        modifiedAt: "not-a-date",
      },
      sensitivityLabel: "Internal",
    },
    chunk: { id: "chunk-memo-0", ordinal: 0, headingPath: [] },
  },
  {
    text: "# Intake SOP › Step 2\nFile the welcome letter.",
    score: 0.5,
    denseScore: 0.55,
    sparseScore: 0.1,
    keywordCoverage: 0.5,
    document: {
      id: "doc-intake",
      title: "Intake SOP",
      sourceId: SRC_1,
      sourceKind: "sharepoint",
      hasOriginal: true,
      metadata: {
        title: "Intake SOP",
        url: INTAKE_URL,
        mimeType: "application/msword",
        sizeBytes: 2048,
        createdAt: "2024-01-02T00:00:00Z",
        modifiedAt: "2024-03-05T10:00:00Z",
      },
      url: INTAKE_URL,
      sensitivityLabel: "Open",
    },
    chunk: {
      id: "chunk-intake-3",
      ordinal: 3,
      headingPath: ["Intake SOP", "Step 2"],
    },
  },
  {
    text: "# Form 8879 checklist\nCollect the signed 8879.",
    score: 0.3,
    denseScore: 0.12,
    sparseScore: 0.3,
    keywordCoverage: 0.6,
    document: {
      id: "doc-form",
      title: "Form 8879 checklist",
      sourceId: SRC_1,
      sourceKind: "git-markdown",
      metadata: {},
    },
    chunk: { id: "chunk-form-0", ordinal: 0, headingPath: ["Checklist"] },
  },
];

export const HISTORY = [
  { role: "user", content: "How do I set up a new customer account?" },
  { role: "assistant", content: "Use the intake SOP [1]." },
];
export const FOLLOW_UP = "and after that?";
export const REWRITE = "what comes after opening a client record";

export interface GeneratorSpec {
  /** The answer text as the stream yields it; `answer()` returns it joined. */
  chunks?: string[];
  /** Thrown by `answer()`, and by `answerStream()` after its `chunks`. */
  fail?: Error;
  /** `screen()` drops every passage it is handed. */
  dropAllContext?: boolean;
}

export interface HarnessOptions {
  corpus?: RetrievalResult[];
  generator?: GeneratorSpec | null;
}

export interface Calls {
  answer: number;
  answerStream: number;
  complete: number;
  /** `[text screened, passages handed in]` per `screen()` call. */
  screen: Array<[string, number]>;
  /** Retrieval query text, per `search()` call. */
  queries: string[];
  /** Chunk ids handed to `answer`/`answerStream`, per call. */
  generatedFrom: string[][];
  prompts: ComposedSystemPrompt[];
}

function fakeGenerator(spec: GeneratorSpec, calls: Calls) {
  const chunks = spec.chunks ?? [];
  const record = (context: RetrievalResult[], prompt: ComposedSystemPrompt) => {
    calls.generatedFrom.push(context.map((r) => r.chunk.id));
    calls.prompts.push(prompt);
  };
  return {
    screen: async (text: string, context: RetrievalResult[]) => {
      calls.screen.push([text, context.length]);
      return spec.dropAllContext ? [] : context;
    },
    complete: async () => {
      calls.complete += 1;
      return REWRITE;
    },
    answer: async (
      _q: string,
      context: RetrievalResult[],
      prompt: ComposedSystemPrompt,
    ) => {
      calls.answer += 1;
      record(context, prompt);
      if (spec.fail) throw spec.fail;
      return { answer: chunks.join("") };
    },
    answerStream: async function* (
      _q: string,
      context: RetrievalResult[],
      prompt: ComposedSystemPrompt,
    ) {
      calls.answerStream += 1;
      record(context, prompt);
      for (const chunk of chunks) yield chunk;
      if (spec.fail) throw spec.fail;
    },
  };
}

export async function harness(options: HarnessOptions = {}) {
  const { corpus = CORPUS, generator = { chunks: [] } } = options;
  const rows: NewAuditLog[] = [];
  const calls: Calls = {
    answer: 0,
    answerStream: 0,
    complete: 0,
    screen: [],
    queries: [],
    generatedFrom: [],
    prompts: [],
  };
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewAuditLog) => {
        rows.push(row);
        return Promise.resolve();
      },
    }),
  };
  const retriever = {
    search: async (q: RetrievalQuery) => {
      calls.queries.push(q.query);
      return corpus;
    },
  };
  const deps = {
    db,
    queue: {},
    retriever,
    embedder: {
      name: "test-embedding-provider",
      model: "test-embedding-model",
    },
    generator: generator ? fakeGenerator(generator, calls) : null,
    objectStore: null,
    logger: pino({ level: "silent" }),
    close: async () => {},
    auditLogContent: "full",
    generationModel: generator ? GENERATION_MODEL : null,
    protectedTermHasher: null,
  } as unknown as CoreDeps;
  const app = await buildServer({
    config: {
      api: { tokens: [TOKEN], principals: [] },
      auth: { provider: "static-token" },
      retrieval: {
        defaultTopK: 8,
        maxChunksPerDocument: 0,
        minDenseSimilarity: MIN_DENSE_SIMILARITY,
      },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await app.ready();
  return { app, rows, calls };
}

export function post(
  app: FastifyInstance,
  url: "/ask" | "/ask/stream",
  payload: Record<string, unknown> = { question: QUESTION },
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${TOKEN}` },
    payload,
  });
}

export interface SseEvent {
  event: string;
  data: unknown;
}

/** Every SSE block, in order. Throws on anything that is not `event`+`data`. */
export function parseSse(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .filter((block) => block !== "")
    .map((block) => {
      const match = /^event: ([a-z]+)\ndata: (.*)$/.exec(block);
      if (!match) throw new Error(`unparseable SSE block: ${block}`);
      return { event: match[1]!, data: JSON.parse(match[2]!) as unknown };
    });
}

/** The exact SSE text a list of events serializes to. */
export function serializeSse(events: SseEvent[]): string {
  return events
    .map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`)
    .join("");
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Replace the one random value, `answerId`, in a response body and the audit
 * rows. Checks it is a v4 UUID and that every ok row carries the same one.
 */
export function normalizeAnswerId(
  raw: string,
  answerId: string | undefined,
  rows: NewAuditLog[],
): { raw: string; rows: NewAuditLog[] } {
  if (answerId === undefined) return { raw, rows };
  if (!UUID.test(answerId)) throw new Error(`not a v4 UUID: ${answerId}`);
  return {
    raw: raw.split(answerId).join(ANSWER_ID),
    rows: rows.map((row) =>
      row.answerId === answerId ? { ...row, answerId: ANSWER_ID } : row,
    ),
  };
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const ALL_RETRIEVED = {
  sourceIds: [SRC_1, SRC_2],
  chunkIds: GENERATED_FROM,
  docIds: ["doc-intake", "doc-memo", "doc-form"],
  retrievedCount: 4,
  topScore: 0.82,
  consumerId: null,
  consumerPromptId: null,
  sourcePromptId: null,
  sourcePromptIds: [],
  systemPromptSha256: NATIVE_SYSTEM_PROMPT.sha256,
};
const NOTHING_RETRIEVED = {
  sourceIds: [],
  chunkIds: [],
  docIds: [],
  retrievedCount: 0,
  topScore: null,
  consumerId: null,
  consumerPromptId: null,
  sourcePromptId: null,
  sourcePromptIds: null,
  systemPromptSha256: null,
};

export type RowSpec = {
  question?: string;
  generated: boolean;
  /** Passages `screen()` removed; every case here reaches screening. */
  screenedOut?: number;
} & (
  { outcome: "ok"; answer: string } | { outcome: "error"; errorCode: string }
);

/** The complete `audit_log` row one request writes (AUDIT_LOG_CONTENT=full). */
export function expectedRow(spec: RowSpec): NewAuditLog {
  const question = spec.question ?? QUESTION;
  const ok = spec.outcome === "ok";
  return {
    principalKind: "admin",
    principalSources: null,
    principalSubject: null,
    questionHash:
      !ok && spec.errorCode === "COMPLIANCE_VIOLATION"
        ? "refused"
        : sha256(question),
    channel: "api",
    model: GENERATION_MODEL,
    embeddingProvider: "test-embedding-provider",
    embeddingModel: "test-embedding-model",
    endpoint: "ask",
    ...(spec.generated ? ALL_RETRIEVED : NOTHING_RETRIEVED),
    answerId: ok ? ANSWER_ID : null,
    questionText: ok ? question : null,
    answerText: ok ? spec.answer : null,
    outcome: spec.outcome,
    errorCode: ok ? null : spec.errorCode,
    screenedOutCount: spec.screenedOut ?? 0,
  } as NewAuditLog;
}

export const COMPLIANCE_MESSAGE =
  "Sensitive data detected in generation input (patterns: SSN). Use self-hosted generation or complete the required consent workflow before sending restricted data to an external API.";
export const EGRESS_MESSAGE =
  'Outbound call to "api.example.test" blocked — not in EGRESS_ALLOWED_HOSTS. Add the host to the allow-list only after confirming a signed DPA is on file.';

/**
 * One request shape, shared by both transports. `row` is the single audit row
 * it must write (null: none); the rest pins what reached the fakes.
 */
export interface Case {
  options: HarnessOptions;
  payload?: Record<string, unknown>;
  /** Whether the generator's answer call ran (and the trace was filled). */
  generated: boolean;
  screen: Array<[string, number]>;
  queries: string[];
  complete?: number;
  row: RowSpec | null;
}

const screenedQuestion: Array<[string, number]> = [[QUESTION, 0]];
const screenedAll: Array<[string, number]> = [
  [QUESTION, 0],
  [QUESTION, 4],
];
const answered = (chunks: string[]): Case => ({
  options: { generator: { chunks } },
  generated: true,
  screen: screenedAll,
  queries: [QUESTION],
  row: { generated: true, outcome: "ok", answer: chunks.join("") },
});
const failed = (fail: Error, errorCode: string, chunks?: string[]): Case => ({
  options: { generator: { fail, ...(chunks ? { chunks } : {}) } },
  generated: true,
  screen: screenedAll,
  queries: [QUESTION],
  row: { generated: true, outcome: "error", errorCode },
});
const noModelCall = (options: HarnessOptions, screen = screenedQuestion) => ({
  options,
  generated: false,
  screen,
  queries: [QUESTION],
  row: { generated: false, outcome: "ok", answer: EMPTY_ANSWER } as RowSpec,
});

export const CASES = {
  answered: answered([
    "Open the client record [1], ",
    "then collect the 8879 [3].",
  ]),
  allowlist: answered([
    "The memo [2] says the letter ",
    "is on file; see [1].",
  ]),
  emptyRetrieval: noModelCall({ corpus: [] }),
  belowFloor: noModelCall({ corpus: BELOW_FLOOR_CORPUS }),
  screenedOut: {
    ...noModelCall({ generator: { dropAllContext: true } }, screenedAll),
    row: {
      generated: false,
      outcome: "ok",
      answer: EMPTY_ANSWER,
      screenedOut: 4,
    },
  },
  badCitations: answered(["See [7] ", "for the rest."]),
  refusal: answered([
    "The available documents do not contain ",
    "enough information to answer that.",
  ]),
  emptyAnswer: answered([""]),
  compliance: failed(
    new ComplianceError(COMPLIANCE_MESSAGE),
    "COMPLIANCE_VIOLATION",
  ),
  egress: failed(new EgressError("api.example.test"), "EGRESS_BLOCKED"),
  generic: failed(
    new Error("connect ECONNREFUSED 10.1.2.3:443"),
    "INTERNAL_ERROR",
  ),
  midStream: failed(new GenerationIncompleteError(), "GENERATION_INCOMPLETE", [
    "Open the client ",
    "record [1]",
  ]),
  followUp: {
    options: { generator: { chunks: ["Next, file the letter [1]."] } },
    payload: { question: FOLLOW_UP, history: HISTORY },
    generated: true,
    complete: 1,
    screen: [
      [FOLLOW_UP, 0],
      [REWRITE, 0],
      [FOLLOW_UP, 4],
    ],
    queries: [REWRITE],
    row: {
      question: FOLLOW_UP,
      generated: true,
      outcome: "ok",
      answer: "Next, file the letter [1].",
    },
  },
  notConfigured: {
    options: { generator: null },
    generated: false,
    screen: [],
    queries: [],
    row: null,
  },
} satisfies Record<string, Case>;

export type CaseName = keyof typeof CASES;

/** Everything the fakes saw for `c` over one transport. */
export function expectedCalls(c: Case, transport: "sync" | "stream"): Calls {
  return {
    answer: c.generated && transport === "sync" ? 1 : 0,
    answerStream: c.generated && transport === "stream" ? 1 : 0,
    complete: c.complete ?? 0,
    screen: c.screen,
    queries: c.queries,
    generatedFrom: c.generated ? [GENERATED_FROM] : [],
    prompts: c.generated ? [NATIVE_SYSTEM_PROMPT] : [],
  };
}

/**
 * Run one case over one transport. Returns the raw body and rows with the
 * `answerId` normalized, after checking the rows carry the client's id.
 */
export async function run(
  c: Case,
  url: "/ask" | "/ask/stream",
  answerIdOf: (raw: string) => string | undefined,
) {
  const { app, rows, calls } = await harness(c.options);
  try {
    const res = await post(app, url, c.payload);
    const normalized = normalizeAnswerId(res.body, answerIdOf(res.body), rows);
    return {
      status: res.statusCode,
      contentType: res.headers["content-type"],
      ...normalized,
      calls,
    };
  } finally {
    await app.close();
  }
}
