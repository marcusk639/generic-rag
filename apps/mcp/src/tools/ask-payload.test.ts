import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import pino from "pino";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { RetrievalResult } from "@rag/core";
import { ComplianceError } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { NATIVE_SYSTEM_PROMPT } from "@rag/rag";
import type { CoreDeps } from "@rag/runtime";
import { registerAsk } from "./ask.js";

/**
 * Pins the `ask` tool's output, a wire contract: the COMPLETE `content`
 * and `structuredContent`, through the real `@rag/services`, plus the single
 * audit row. Only the db, retriever and generator are faked; only `answerId`
 * is normalized.
 */

const SRC_1 = "11111111-1111-1111-1111-111111111111";
const SRC_2 = "22222222-2222-2222-2222-222222222222";
const QUESTION = "how do I open a new client";
const GENERATION_MODEL = "test-generation-model";
const ANSWER_ID = "<answerId>";
const ANSWER = "Open the record [1]; the letter is on file [2].";
const EMPTY_ANSWER =
  "The available documents do not contain enough information to answer that.";
const DISCLAIMER =
  "Draft — AI-generated and may be inaccurate. Requires review by a qualified practitioner before use.";
const INTAKE_URL = "https://sp.example.test/sites/ops/SOP/Intake.docx";
const COMPLIANCE_MESSAGE =
  "Sensitive data detected in generation input (patterns: SSN). Use self-hosted generation or complete the required consent workflow before sending restricted data to an external API.";

const CORPUS = [
  {
    text: "# Intake SOP › Step 1\nOpen the client record.",
    score: 1,
    denseScore: 0.82,
    sparseScore: 0.4,
    document: {
      id: "doc-intake",
      title: "Intake SOP",
      sourceId: SRC_1,
      sourceKind: "sharepoint",
      url: INTAKE_URL,
      hasOriginal: true,
      metadata: {
        url: INTAKE_URL,
        modifiedAt: "2024-03-05T10:00:00Z",
        author: "Pat Example",
      },
      label: { id: "l-open", name: "Open", exposeSourceUrl: true },
    },
    chunk: { id: "chunk-intake-2", ordinal: 2, headingPath: ["Step 1"] },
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
      url: "https://sp.example.test/Clients/Smith Family/2024/onboarding.msg",
      metadata: { from: "alice@client.example" },
      label: { id: "l-internal", name: "Internal", exposeSourceUrl: false },
    },
    chunk: { id: "chunk-memo-0", ordinal: 0, headingPath: [] },
  },
  // Under the floor with no keyword signal: never reaches the generator.
  {
    text: "# Holiday schedule\nThe office closes on new year's day.",
    score: 0.2,
    denseScore: 0.1,
    sparseScore: 0,
    document: {
      id: "doc-misc",
      title: "Holiday schedule",
      sourceId: SRC_1,
      sourceKind: "git-markdown",
      metadata: {},
    },
    chunk: { id: "chunk-misc-0", ordinal: 0, headingPath: [] },
  },
] as unknown as RetrievalResult[];

interface Spec {
  corpus?: RetrievalResult[];
  generator?: { answer?: string; fail?: Error } | null;
}

function harness({ corpus = CORPUS, generator = { answer: ANSWER } }: Spec) {
  const rows: NewAuditLog[] = [];
  const answerCalls: string[][] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewAuditLog) => {
        rows.push(row);
        return Promise.resolve();
      },
    }),
  };
  const fake = generator && {
    screen: async (_q: string, context: RetrievalResult[]) => context,
    answer: async (_q: string, context: RetrievalResult[]) => {
      answerCalls.push(context.map((r) => r.chunk.id));
      if (generator.fail) throw generator.fail;
      return { answer: generator.answer ?? "" };
    },
  };
  const deps = {
    db,
    retriever: { search: async () => corpus },
    embedder: {
      name: "test-embedding-provider",
      model: "test-embedding-model",
    },
    generator: fake,
    logger: pino({ level: "silent" }),
    auditLogContent: "full",
    generationModel: generator ? GENERATION_MODEL : null,
    protectedTermHasher: null,
    config: {
      retrieval: {
        defaultTopK: 8,
        maxChunksPerDocument: 0,
        minDenseSimilarity: 0.3,
      },
    },
  } as unknown as CoreDeps;
  return { deps, rows, answerCalls };
}

/** Run the real `ask` handler, captured from `registerTool`. */
async function askTool(deps: CoreDeps): Promise<CallToolResult> {
  let handler:
    ((args: { question: string }) => Promise<CallToolResult>) | null = null;
  registerAsk(
    {
      registerTool: (_name: string, _config: unknown, h: typeof handler) => {
        handler = h;
      },
    } as unknown as McpServer,
    deps,
    { enforcedSourceIds: null, aclPrincipals: null },
    null,
    { principal: { kind: "admin" }, channel: "mcp" },
  );
  return handler!({ question: QUESTION });
}

/** Replace `answerId` in the result and rows, after checking they agree. */
function normalize(result: CallToolResult, rows: NewAuditLog[]) {
  const structured = result.structuredContent as
    Record<string, unknown> | undefined;
  const answerId = structured?.answerId;
  if (typeof answerId !== "string") return { result, rows };
  expect(answerId).toMatch(/^[0-9a-f-]{36}$/);
  return {
    result: {
      ...result,
      structuredContent: { ...structured, answerId: ANSWER_ID },
    },
    rows: rows.map((r) =>
      r.answerId === answerId ? { ...r, answerId: ANSWER_ID } : r,
    ),
  };
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function row(
  generated: boolean,
  end: { answer: string } | { errorCode: string },
): NewAuditLog {
  const ok = "answer" in end;
  return {
    principalKind: "admin",
    principalSources: null,
    principalSubject: null,
    questionHash:
      !ok && end.errorCode === "COMPLIANCE_VIOLATION"
        ? "refused"
        : sha256(QUESTION),
    channel: "mcp",
    model: GENERATION_MODEL,
    embeddingProvider: "test-embedding-provider",
    embeddingModel: "test-embedding-model",
    sourceIds: generated ? [SRC_1, SRC_2] : [],
    chunkIds: generated ? ["chunk-intake-2", "chunk-memo-0"] : [],
    docIds: generated ? ["doc-intake", "doc-memo"] : [],
    retrievedCount: generated ? 2 : 0,
    endpoint: "ask",
    topScore: generated ? 0.82 : null,
    answerId: ok ? ANSWER_ID : null,
    questionText: ok ? QUESTION : null,
    answerText: ok ? end.answer : null,
    consumerId: null,
    consumerPromptId: null,
    sourcePromptId: null,
    sourcePromptIds: generated ? [] : null,
    systemPromptSha256: generated ? NATIVE_SYSTEM_PROMPT.sha256 : null,
    outcome: ok ? "ok" : "error",
    errorCode: ok ? null : end.errorCode,
    // Every case here reaches screening, which removes nothing; the failures
    // come later, from the answer call.
    screenedOutCount: 0,
  };
}

const CITATIONS = [
  {
    index: 1,
    documentId: "doc-intake",
    title: "Intake SOP",
    url: INTAKE_URL,
    downloadable: true,
    chunkId: "chunk-intake-2",
    chunkIds: ["chunk-intake-2"],
    score: 1,
    modifiedAt: "2024-03-05",
    sensitivityLabel: "Open",
  },
  {
    index: 2,
    documentId: "doc-memo",
    title: "Onboarding memo",
    downloadable: false,
    chunkId: "chunk-memo-0",
    chunkIds: ["chunk-memo-0"],
    score: 0.7,
    sensitivityLabel: "Internal",
  },
];

const toolError = (code: string, message: string) => ({
  content: [{ type: "text", text: message }],
  structuredContent: { error: { code, message } },
  isError: true,
});

describe("ask tool — complete payload", () => {
  it("answered", async () => {
    const { deps, rows, answerCalls } = harness({});
    const out = normalize(await askTool(deps), rows);
    expect(out.result).toEqual({
      content: [
        {
          type: "text",
          text:
            `⚠ ${DISCLAIMER}\n\n${ANSWER}\n\nSources:\n` +
            `[1] Intake SOP — ${INTAKE_URL} — download: /documents/doc-intake/download — Label: Open\n` +
            `[2] Onboarding memo — id=doc-memo — Label: Internal`,
        },
      ],
      structuredContent: {
        answer: ANSWER,
        citations: CITATIONS,
        retrievedCount: 2,
        reviewStatus: "draft_requires_practitioner_review",
        disclaimer: DISCLAIMER,
        answerId: ANSWER_ID,
        citationWarnings: [],
      },
    });
    expect(out.rows).toEqual([row(true, { answer: ANSWER })]);
    expect(answerCalls).toEqual([["chunk-intake-2", "chunk-memo-0"]]);
  });

  it("empty retrieval", async () => {
    const { deps, rows, answerCalls } = harness({ corpus: [] });
    const out = normalize(await askTool(deps), rows);
    expect(out.result).toEqual({
      content: [{ type: "text", text: `⚠ ${DISCLAIMER}\n\n${EMPTY_ANSWER}` }],
      structuredContent: {
        answer: EMPTY_ANSWER,
        citations: [],
        retrievedCount: 0,
        reviewStatus: "draft_requires_practitioner_review",
        disclaimer: DISCLAIMER,
        answerId: ANSWER_ID,
        citationWarnings: [],
      },
    });
    expect(out.rows).toEqual([row(false, { answer: EMPTY_ANSWER })]);
    expect(answerCalls).toEqual([]);
  });

  it("failed with a generic generator error", async () => {
    const { deps, rows } = harness({
      generator: { fail: new Error("connect ECONNREFUSED 10.1.2.3:443") },
    });
    const out = normalize(await askTool(deps), rows);
    expect(out.result).toEqual(
      toolError("INTERNAL_ERROR", "Internal server error"),
    );
    expect(out.rows).toEqual([row(true, { errorCode: "INTERNAL_ERROR" })]);
  });

  it("failed with COMPLIANCE_VIOLATION", async () => {
    const { deps, rows } = harness({
      generator: { fail: new ComplianceError(COMPLIANCE_MESSAGE) },
    });
    const out = normalize(await askTool(deps), rows);
    expect(out.result).toEqual(
      toolError("COMPLIANCE_VIOLATION", COMPLIANCE_MESSAGE),
    );
    expect(out.rows).toEqual([
      row(true, { errorCode: "COMPLIANCE_VIOLATION" }),
    ]);
  });

  it("with no generator configured", async () => {
    const { deps, rows } = harness({ generator: null });
    expect(await askTool(deps)).toEqual({
      content: [
        {
          type: "text",
          text: "No generation provider is configured on this MCP server. Set GENERATION_PROVIDER and GENERATION_MODEL (and the matching API key) to enable `ask`, or use `search_documents` to retrieve passages and synthesize the answer yourself.",
        },
      ],
      isError: true,
    });
    expect(rows).toEqual([]);
  });
});
