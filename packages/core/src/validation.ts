import { z } from "zod";

/*
 * zod <4.6.6 validates every element of an array, and every entry of a record,
 * before a .max()/.refine() bound rejects it, collecting one issue per failing
 * element, so a 25 MB body of `[1,1,1,…]` cost memory proportional to its
 * length (GHSA-mrhx-c7xc-m3w5). We are on a patched zod 4 now; the helpers stay
 * as defense in depth, capping work before validation whatever zod does.
 * They truncate an oversized input to `max + 1`, so the bound still rejects it
 * but the issue list stays small. z.preprocess keeps the inner schema (and its
 * maxItems) in the MCP tool JSON schemas; tool-schemas.test.ts pins that.
 */
export function boundedArray<T extends z.ZodTypeAny>(item: T, max: number) {
  return z.preprocess(
    (v) => (Array.isArray(v) && v.length > max ? v.slice(0, max + 1) : v),
    z.array(item).max(max),
  );
}

function boundedRecord<K extends z.ZodString, V extends z.ZodTypeAny>(
  key: K,
  value: V,
  maxKeys: number,
  message: string,
) {
  return z.preprocess(
    (v) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return v;
      const entries = Object.entries(v);
      return entries.length > maxKeys
        ? Object.fromEntries(entries.slice(0, maxKeys + 1))
        : v;
    },
    z.record(key, value).refine((obj) => Object.keys(obj).length <= maxKeys, {
      message,
    }),
  );
}

/** Upper bound on `sourceIds` for /search, /ask and the MCP tools. */
export const MAX_SOURCE_IDS = 100;
export const sourceIdsSchema = boundedArray(z.string().guid(), MAX_SOURCE_IDS);

/**
 * Shared bounded metadata-filter schema for `/search`, `/ask`, and the MCP
 * `search_documents`/`ask` tools. Single-sourced here so the DoS caps can't
 * drift between transports.
 *
 * Without these bounds an authenticated caller could send hundreds of keys,
 * each with hundreds of multi-KB values, ballooning the hybrid-search SQL into
 * a massive N-way OR scan (query amplification / DoS).
 */
export const MAX_FILTER_VALUE_LEN = 256;
export const MAX_FILTER_VALUES_PER_KEY = 50;
export const MAX_FILTER_KEY_LEN = 64;
export const MAX_FILTER_KEYS = 20;

const FilterValue = z.union([
  z.string().max(MAX_FILTER_VALUE_LEN),
  boundedArray(z.string().max(MAX_FILTER_VALUE_LEN), MAX_FILTER_VALUES_PER_KEY),
]);

export const filterSchema = boundedRecord(
  z.string().max(MAX_FILTER_KEY_LEN),
  FilterValue,
  MAX_FILTER_KEYS,
  `filter accepts at most ${MAX_FILTER_KEYS} keys`,
);

/**
 * Bounded conversation history for `/ask`, `/ask/stream`, and the MCP `ask`
 * tool. A DoS bound only — how many turns actually feed the follow-up rewrite
 * is decided server-side by the condenser, never by clients.
 */
export const MAX_HISTORY_TURNS = 12;
export const MAX_HISTORY_TURN_CHARS = 4000;

export const conversationHistorySchema = boundedArray(
  z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(MAX_HISTORY_TURN_CHARS),
  }),
  MAX_HISTORY_TURNS,
);

/**
 * Upper bound on `topK` for /ask and the MCP `ask` tool. Every retrieved chunk
 * (~800 tokens) lands in the generation prompt, so a caller-chosen 100 meant an
 * ~80k-token prompt per request. /search returns chunks without generating and
 * keeps its own, larger bound.
 */
export const MAX_ASK_TOP_K = 30;
