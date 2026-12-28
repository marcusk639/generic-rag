import pino from "pino";
import { buildTermDictionary, createTextScreen } from "@rag/term-screen";
import type {
  ContentScreen,
  RetrievalQuery,
  RetrievalResult,
  SensitivePatternSetName,
} from "@rag/core";
import { EgressPolicy } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { OpenAIGenerator, type SensitivePolicy } from "@rag/rag";

/**
 * Shared fixture for the screening tests on all five query paths:
 * `apps/api/src/routes/screening.test.ts` (/search, /ask, /ask/stream) and
 * `apps/mcp/src/tools/screening.test.ts` (search_documents, ask).
 *
 * Unlike the payload harnesses, nothing that screens is faked: the content
 * screen is the real `@rag/term-screen` text screen with a one-name test
 * term list, and the generator is the real `OpenAIGenerator` with only its
 * SDK call stubbed. Only the db and the retriever are fakes.
 *
 * It lives in apps/mcp because the MCP typecheck covers test files and would
 * reject a module outside its rootDir; the API typecheck excludes test files,
 * so the API test can import it from here.
 */

/** The one fake client in the test dictionary. */
export const CLIENT_NAME = "Avery Quillfeather";
/** The SSA-voided specimen SSN, the same one the runtime self-test uses. */
export const SSN = "078-05-1120";

export const GENERATION_MODEL = "test-generation-model";
export const DEFAULT_TOP_K = 8;
export const MIN_DENSE_SIMILARITY = 0.3;
export const ANSWER = "Open the client record [1].";

export const SSN_QUERY = `open a client record for SSN ${SSN}`;
export const CLIENT_QUERY = `open a client record for ${CLIENT_NAME}`;
/** A contextual `us-tax` hit (`taxpayer+amount`); clean under the default sets. */
export const US_TAX_TEXT = "The taxpayer owes $4,200 in penalties.";
export const US_TAX_SETS: readonly SensitivePatternSetName[] = [
  "us-identifiers",
  "us-tax",
];

/** The real in-process term screen, behind the async `ContentScreen` contract. */
export function testContentScreen(): ContentScreen {
  const text = createTextScreen({
    dictionary: buildTermDictionary([{ first: "Avery", last: "Quillfeather" }]),
  });
  return {
    namesEnabled: text.namesEnabled,
    screen: async (t) => text.screen(t),
  };
}

const SRC = "11111111-1111-1111-1111-111111111111";

function passage(id: string, title: string, text: string, score: number) {
  return {
    text,
    score,
    denseScore: 0.9,
    sparseScore: 0.2,
    document: {
      id: `doc-${id}`,
      title,
      sourceId: SRC,
      sourceKind: "git-markdown",
      metadata: {},
    },
    chunk: { id: `chunk-${id}`, ordinal: 0, headingPath: [] },
  } as unknown as RetrievalResult;
}

export const P_SSN = passage(
  "ssn",
  "Payroll setup",
  `Example employee record: SSN ${SSN}.`,
  1,
);
export const P_CLIENT = passage(
  "client",
  "Engagement memo",
  `The ${CLIENT_NAME} engagement letter is on file.`,
  0.9,
);
export const P_US_TAX = passage("tax", "Penalty letters", US_TAX_TEXT, 0.8);
export const P_CLEAN = passage(
  "clean",
  "Intake SOP",
  "Open the client record, then file the engagement letter.",
  0.6,
);
export const P_CLEAN_2 = passage(
  "clean-2",
  "Billing SOP",
  "Send the first invoice after the engagement letter is signed.",
  0.5,
);

/** Every screened passage ranked above the clean one. */
export const MIXED_CORPUS = [P_SSN, P_CLIENT, P_CLEAN];

/** Content-screen refusal of a search query, as `search.ts` words it today. */
export const searchQueryRefusal = (category: string) =>
  `Protected content detected in the search query (content screen: ${category}). ` +
  "Remove protected names and identifiers from the query and search again.";

/** Content-screen refusal of a question, as `screen-context.ts` words it today. */
export const questionRefusal = (category: string) =>
  `Protected content detected in the question (content screen: ${category}). ` +
  "Remove protected names and identifiers from the question and ask again.";

/**
 * The fields every request refused for its query or question carries in its
 * single audit row. Refused before retrieval, so passage screening never ran.
 */
export const refusedRow = (endpoint: "search" | "ask", channel: string) => ({
  endpoint,
  channel,
  outcome: "error",
  errorCode: "COMPLIANCE_VIOLATION",
  questionHash: "refused",
  questionText: null,
  retrievedCount: 0,
  chunkIds: [],
  screenedOutCount: null,
});

/** The user message the stubbed SDK was sent, per call. */
export interface SdkCall {
  stream: boolean;
  prompt: string;
}

interface OpenAIParams {
  stream?: boolean;
  messages: Array<{ role: string; content: string }>;
}

/** The real `OpenAIGenerator`, screening with `contentScreen`; only the SDK call is stubbed. */
function realGenerator(contentScreen: ContentScreen, sdkCalls: SdkCall[]) {
  const generator = new OpenAIGenerator({
    apiKey: "test-key",
    model: GENERATION_MODEL,
    egressPolicy: new EgressPolicy(["api.openai.com"]),
    sensitivePolicy: "block",
    contentScreen,
  });
  const sdk = (
    generator as unknown as {
      client: { chat: { completions: { create: unknown } } };
    }
  ).client;
  sdk.chat.completions.create = async (params: OpenAIParams) => {
    sdkCalls.push({
      stream: params.stream === true,
      prompt: params.messages.find((m) => m.role === "user")?.content ?? "",
    });
    return params.stream
      ? (async function* () {
          yield {
            choices: [{ delta: { content: ANSWER }, finish_reason: "stop" }],
          };
        })()
      : { choices: [{ message: { content: ANSWER }, finish_reason: "stop" }] };
  };
  return generator;
}

export interface ScreeningSpec {
  corpus: RetrievalResult[];
  /** False: a search-only deployment (no generation provider). */
  generator: boolean;
  /** Set on the deps the services receive; search screens with both. */
  sensitivePolicy?: SensitivePolicy;
  sensitivePatternSets?: readonly SensitivePatternSetName[];
}

/**
 * Deps for either app (cast to its own `Deps`), with what the fakes saw.
 * The same `ContentScreen` goes to the services and the generator, as in
 * production.
 */
export function screeningDeps(spec: ScreeningSpec) {
  const rows: NewAuditLog[] = [];
  const sdkCalls: SdkCall[] = [];
  const queries: string[] = [];
  const contentScreen = testContentScreen();
  const deps: Record<string, unknown> = {
    db: {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({
        values: (row: NewAuditLog) => {
          rows.push(row);
          return Promise.resolve();
        },
      }),
    },
    queue: {},
    retriever: {
      search: async (q: RetrievalQuery) => {
        queries.push(q.query);
        return spec.corpus;
      },
    },
    embedder: {
      name: "test-embedding-provider",
      model: "test-embedding-model",
    },
    generator: spec.generator ? realGenerator(contentScreen, sdkCalls) : null,
    objectStore: null,
    logger: pino({ level: "silent" }),
    close: async () => {},
    auditLogContent: "full",
    generationModel: spec.generator ? GENERATION_MODEL : null,
    protectedTermHasher: null,
    contentScreen,
    config: {
      retrieval: {
        defaultTopK: DEFAULT_TOP_K,
        maxChunksPerDocument: 0,
        minDenseSimilarity: MIN_DENSE_SIMILARITY,
      },
    },
    ...(spec.sensitivePolicy ? { sensitivePolicy: spec.sensitivePolicy } : {}),
    ...(spec.sensitivePatternSets
      ? { sensitivePatternSets: spec.sensitivePatternSets }
      : {}),
  };
  return { deps, rows, sdkCalls, queries };
}

/** Chunk ids of a result list, in order. */
export const chunkIds = (results: ReadonlyArray<{ chunk: { id: string } }>) =>
  results.map((r) => r.chunk.id);
