import type { AuthorizationScope, SanitizedRetrievalResult } from "@rag/core";
import {
  DEFAULT_SENSITIVE_PATTERN_SETS,
  sanitizeRetrievalResults,
} from "@rag/core";
import { screenPassages, screenQuery, type DroppedContext } from "@rag/rag";
import { dropDuplicateChunks } from "./ask.js";
import {
  assertAuditCallerArgument,
  recordRetrievalAudit,
  type AuditCaller,
} from "./audit.js";
import { NO_MODEL_PROVENANCE } from "./consumer-prompts.js";
import type { ServiceDeps, ServiceLogger } from "./deps.js";

/**
 * Candidates fetched per requested result. The same SOP is often indexed as
 * several files; collapsing those copies would otherwise return fewer than
 * `topK` distinct passages.
 */
const DUPLICATE_OVERFETCH_MULTIPLIER = 2;

export interface SearchInput {
  query: string;
  /** Falls back to `defaultTopK` when omitted. */
  topK?: number;
  sourceIds?: string[];
  filter?: Record<string, string | string[]>;
}

/**
 * Hybrid retrieval. Transport-agnostic core of POST /search and the
 * `search_documents` MCP tool.
 *
 * `scope` is the MANDATORY confidentiality boundary (P1): the principal's
 * enforced source-id set (admin => all; scoped => only its sources; missing =>
 * deny all). It is passed to the retriever, which intersects it with any caller
 * `sourceIds` so the optional caller filter can only narrow WITHIN the scope.
 *
 * Results pass through the metadata allowlist (P2) before returning, so
 * non-exposable metadata (author/from/to/subject/connector `extra`) never
 * leaves the service regardless of transport.
 *
 * Every call writes one `audit_log` row on behalf of `caller`, including a
 * refused or failed one.
 */
export async function searchDocuments(
  deps: ServiceDeps,
  input: SearchInput,
  defaultTopK: number,
  scope: AuthorizationScope,
  caller: AuditCaller,
): Promise<SanitizedRetrievalResult[]> {
  assertAuditCallerArgument(caller);
  const audited = {
    caller,
    endpoint: "search",
    question: input.query,
    // No model call, so no system prompt to attribute.
    provenance: NO_MODEL_PROVENANCE,
  } as const;
  try {
    const { results, screenedOut } = await search(
      deps,
      input,
      defaultTopK,
      scope,
    );
    recordRetrievalAudit(deps, {
      ...audited,
      retrieved: results,
      screenedOut,
      outcome: "ok",
      answer: null,
      answerId: null,
    });
    return results;
  } catch (err) {
    recordRetrievalAudit(deps, {
      ...audited,
      retrieved: [],
      outcome: "error",
      error: err,
    });
    throw err;
  }
}

interface SearchOutcome {
  results: SanitizedRetrievalResult[];
  /** Passages the result screen removed (before the topK cut). */
  screenedOut: number;
}

async function search(
  deps: ServiceDeps,
  input: SearchInput,
  defaultTopK: number,
  scope: AuthorizationScope,
): Promise<SearchOutcome> {
  // Backstops for cast test doubles only: the fields are required on
  // ServiceDeps, and a missing one must never mean "no screening".
  const policy = deps.sensitivePolicy ?? "block";
  const patternSets =
    deps.sensitivePatternSets ?? DEFAULT_SENSITIVE_PATTERN_SETS;

  // The query is embedded by the configured provider, which may be an external
  // API, so it is screened first: the content screen (a query holding a protected term
  // must not reach the embedding API), then the sensitive-data policy, exactly
  // as /ask screens a question. Neither needs a generator: a search-only
  // deployment embeds the query just the same. Labels only, never text.
  await screenQuery(input.query, {
    policy,
    patternSets,
    contentScreen: deps.contentScreen,
    onSensitiveDetected: (patterns) =>
      deps.logger.warn(
        { patterns, stage: "query", marker: "search.sensitive.warned" },
        "sensitive patterns in a search query (not blocking under warn)",
      ),
    subject: "search query",
  });
  const topK = input.topK ?? defaultTopK;
  const results = await deps.retriever.search(
    {
      query: input.query,
      topK: topK * DUPLICATE_OVERFETCH_MULTIPLIER,
      ...(input.sourceIds ? { sourceIds: input.sourceIds } : {}),
      ...(input.filter ? { filter: input.filter } : {}),
    },
    scope,
  );
  // Search results go verbatim to MCP clients (external models), and the
  // index can still hold documents ingested before the screens existed or in
  // report mode. Screened before the topK cut, so a dropped passage makes room
  // for a clean one. A throwing screen propagates: no unscreened results.
  const { kept, dropped, warned } = await screenPassages(
    dropDuplicateChunks(results),
    policy,
    patternSets,
    deps.contentScreen,
  );
  logScreenedResults(deps.logger, dropped, warned);
  return {
    results: sanitizeRetrievalResults(kept.slice(0, topK)),
    screenedOut: dropped.length,
  };
}

const CLIENT_SCREEN_PREFIX = "client-screen:";

/**
 * One warn per marker, so existing alerts keep firing: client-screen drops
 * under `search.client_screen.dropped` (raw categories, as before), sensitive
 * drops under `search.sensitive.dropped`, and under `warn` the non-blocking
 * matches under `search.sensitive.warned`. Categories and labels only.
 */
function logScreenedResults(
  logger: ServiceLogger,
  dropped: readonly DroppedContext[],
  warned: readonly string[],
): void {
  const categories = new Set<string>();
  const labels = new Set<string>();
  let clientDropped = 0;
  for (const d of dropped) {
    if (d.patterns.some((p) => p.startsWith(CLIENT_SCREEN_PREFIX))) {
      clientDropped += 1;
      for (const p of d.patterns)
        categories.add(p.slice(CLIENT_SCREEN_PREFIX.length));
    } else for (const p of d.patterns) labels.add(p);
  }
  if (clientDropped > 0) {
    logger.warn(
      {
        dropped: clientDropped,
        categories: [...categories].sort(),
        marker: "search.client_screen.dropped",
      },
      "content screen removed search results; re-sync the affected sources",
    );
  }
  const sensitiveDropped = dropped.length - clientDropped;
  if (sensitiveDropped > 0) {
    logger.warn(
      {
        dropped: sensitiveDropped,
        patterns: [...labels].sort(),
        marker: "search.sensitive.dropped",
      },
      "sensitive-data screen removed search results",
    );
  }
  if (warned.length > 0) {
    logger.warn(
      {
        patterns: [...warned],
        stage: "results",
        marker: "search.sensitive.warned",
      },
      "sensitive patterns in returned search results (not blocking under warn)",
    );
  }
}
