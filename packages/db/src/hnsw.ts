/** pgvector's accepted range for `hnsw.ef_search`. */
const EF_SEARCH_MIN = 40;
const EF_SEARCH_MAX = 1000;
const EF_SEARCH_DEFAULT = 100;

/**
 * `hnsw.ef_search` for a hybrid query whose dense arm asks for `densePool`
 * rows. An HNSW index scan returns at most `ef_search` tuples, so a
 * `LIMIT densePool` above it is silently truncated — the dense arm of RRF
 * would see fewer candidates than the sparse arm (reranking and per-document
 * cap over-fetch both push the pool past the old fixed 100).
 */
export function resolveEfSearch(densePool: number, override?: number): number {
  const wanted = Math.max(
    EF_SEARCH_MIN,
    override ?? EF_SEARCH_DEFAULT,
    densePool,
  );
  return Math.min(EF_SEARCH_MAX, Math.ceil(wanted));
}

/**
 * Per-arm candidate pool for hybrid search. Capped at pgvector's ef_search
 * maximum: beyond it the dense arm is truncated by the index anyway, and an
 * uncapped sparse arm would then fuse a longer list against a shorter one.
 * Never below `topK`, or the final LIMIT could not be met.
 */
export function resolveCandidatePool(topK: number, multiplier: number): number {
  return Math.max(topK, Math.min(topK * multiplier, EF_SEARCH_MAX));
}

export type IterativeScanMode = "off" | "strict_order" | "relaxed_order";

const ITERATIVE_SCAN_MODES: ReadonlySet<string> = new Set([
  "off",
  "strict_order",
  "relaxed_order",
]);

/**
 * `off` has to be set, not left alone: pgvector 1.0 changed the server default
 * of `hnsw.iterative_scan` from `off` to `strict_order`. Before 0.8.0 the
 * setting does not exist and a plain `SET` would error on the reserved `hnsw`
 * prefix, so it is set only when `current_setting(..., true)` finds it (NULL,
 * not an error, when missing). The `'[0]'::vector` literal is coerced at parse
 * time, which loads the pgvector library — and so defines the setting — before
 * the setting is read, even on a connection that has not touched a vector
 * yet. Checked live on pgvector 1.0.0 (sets off, from a strict_order default)
 * and 0.7.4 (no rows, no error), fresh connection and after the library is
 * loaded. Replaces a `pg_settings` scan (~350 rows) on every search.
 */
const ITERATIVE_SCAN_OFF = `SELECT set_config('hnsw.iterative_scan', 'off', true)
  WHERE '[0]'::vector IS NOT NULL
    AND current_setting('hnsw.iterative_scan', true) IS NOT NULL`;

/**
 * Statements for pgvector's iterative index scan (0.8.0+). With a
 * selective filter, a plain HNSW scan stops after `ef_search` tuples and the
 * filter can leave fewer than `LIMIT` rows; an iterative scan keeps walking
 * the graph until the limit is met or `max_scan_tuples` is reached. The values
 * are interpolated raw, so both are validated here: the mode against a fixed
 * set, the tuple cap as a positive integer.
 */
export function iterativeScanStatements(
  mode: IterativeScanMode,
  maxScanTuples?: number,
): string[] {
  if (!ITERATIVE_SCAN_MODES.has(mode)) {
    throw new Error(`invalid hnsw iterative scan mode: ${String(mode)}`);
  }
  if (
    maxScanTuples !== undefined &&
    (!Number.isInteger(maxScanTuples) || maxScanTuples <= 0)
  ) {
    throw new Error(
      `hnsw max_scan_tuples must be a positive integer, got ${maxScanTuples}`,
    );
  }
  if (mode === "off") return [ITERATIVE_SCAN_OFF];
  const statements = [`SET LOCAL hnsw.iterative_scan = ${mode}`];
  if (maxScanTuples !== undefined) {
    statements.push(`SET LOCAL hnsw.max_scan_tuples = ${maxScanTuples}`);
  }
  return statements;
}
