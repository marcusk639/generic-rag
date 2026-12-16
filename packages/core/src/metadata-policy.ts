import type {
  DocumentMetadata,
  RetrievalResult,
  RetrievedLabel,
} from "./types.js";

/**
 * Metadata-exposure allowlist — the PII boundary for this corpus.
 *
 * This RAG system indexes an organization's confidential corpus: client emails
 * (Gmail/Outlook connectors), financial workpapers, and engagement documents. The
 * `DocumentMetadata` shape (see `types.ts`) is populated from connector and
 * message-header data and therefore carries client-identifying PII —
 * sender/recipient email addresses, author names, and email subject lines
 * (which routinely contain client names, SSN fragments, return years, etc.).
 *
 * `RetrievalResult.document.metadata` returns the WHOLE metadata object on
 * every search/ask hit, so without a filter any API-token holder doing a
 * search would receive real names, addresses, and subjects BEFORE even
 * reading a chunk body. That is the exact harm this allowlist prevents.
 *
 * Policy: DEFAULT-DENY. Only fields explicitly listed here may cross the API /
 * MCP boundary in a retrieval/document response. Everything else is dropped —
 * including any unknown keys that flow in via the `.passthrough()` on the
 * `DocumentMetadata` schema or connector-specific `extra` blobs whose contents
 * we cannot vouch for as PII-free.
 *
 * EXPOSED (non-PII, needed for citation / display / client-side filtering):
 *   - title      document title shown in citations
 *   - url        link back to the source document
 *   - mimeType   document type (for icon / handling)
 *   - sizeBytes  document size (display only)
 *   - createdAt  ISO timestamp (display / sort)
 *   - modifiedAt ISO timestamp (display / sort)
 *
 * The sensitivity label is NOT a metadata field: it lives in its own columns
 * and is returned as `document.sensitivityLabel` (the name) by
 * `sanitizeRetrievalResult`. A legacy `docClass` key in stored metadata is
 * no longer exposed.
 *
 * `url` is allowlisted but CONDITIONAL, because the connector URL embeds the
 * same client-named folder path that `path` is stripped for. It has THREE
 * carriers, each gated by `isSourceUrlExposable(label)` in a different
 * place — an exposure fix has to cover all three, and this allowlist governs
 * only the first:
 *   1. `metadata.url`          — `sanitizeMetadata` (below)
 *   2. `document.url`          — `sanitizeRetrievalResult` (below); NOT an
 *                                allowlist entry, so this list never reached it
 *   3. `Citation.url`          — `buildCitations` (@rag/rag prompt-context),
 *                                built from the RAW `RetrievalResult`, so
 *                                neither function above reaches it
 *
 * STRIPPED (PII or unvetted):
 *   - path       folder location — in client-facing work, folder names routinely carry
 *                client names ("Clients/Smith Family/2024"); kept internally
 *                for structural exclusion only
 *   - author     person name
 *   - from       sender email address (email connectors)
 *   - to         recipient email addresses (email connectors)
 *   - subject    email subject line — frequently client-identifying
 *   - extra      free-form connector blob (drive ids, owner emails, etc.) — unvetted
 *   - <any other key>  default-deny: passthrough/unknown keys never escape
 *
 * If a new non-PII display field is genuinely needed at the boundary, add it
 * here deliberately — do NOT widen this to default-allow.
 */
export const EXPOSABLE_METADATA_FIELDS = [
  "title",
  "url",
  "mimeType",
  "sizeBytes",
  "createdAt",
  "modifiedAt",
] as const satisfies readonly (keyof DocumentMetadata)[];

/** The subset of `DocumentMetadata` that is safe to return across a boundary. */
export type ExposedMetadata = Pick<
  DocumentMetadata,
  (typeof EXPOSABLE_METADATA_FIELDS)[number]
>;

/**
 * Pure, output-path-only allowlist filter for `DocumentMetadata`.
 *
 * Returns a NEW object containing only the allowlisted, non-PII fields whose
 * values are present (not `undefined`). Never mutates the input. Apply this
 * ONLY when serializing metadata to an external caller — never on the internal
 * retrieval/filtering/ranking path, which still needs the full metadata (e.g.
 * `metadata->>from` filters in hybrid search).
 */
/**
 * Whether a document's source URL may cross the boundary.
 *
 * `metadata.url` is the connector's link to the document; for SharePoint it is
 * the `webUrl`, which embeds the folder path. Those folders are often
 * named for clients ("Clients/Smith Family/2024") -- which is precisely why
 * `metadata.path` is stripped above. The URL carries the same path in a
 * different field, is never examined by Layer 1.5 and never rewritten by
 * Layer 1, and reaches every citation.
 *
 * Whether a link back is safe is a property of the document's sensitivity
 * label (`expose_source_url`, configured per label in the catalogue). An
 * ABSENT label is treated as the strictest case on purpose: an unlabelled
 * row is not evidence that its location is safe to show.
 */
export function isSourceUrlExposable(
  label: Pick<RetrievedLabel, "exposeSourceUrl"> | null | undefined,
): boolean {
  return label?.exposeSourceUrl === true;
}

export function sanitizeMetadata(
  metadata: DocumentMetadata,
  label?: Pick<RetrievedLabel, "exposeSourceUrl"> | null,
): ExposedMetadata {
  const safe: Record<string, unknown> = {};
  const urlExposable = isSourceUrlExposable(label);
  for (const key of EXPOSABLE_METADATA_FIELDS) {
    if (key === "url" && !urlExposable) continue;
    const value = metadata[key];
    if (value !== undefined) {
      safe[key] = value;
    }
  }
  return safe as ExposedMetadata;
}

/**
 * A `RetrievalResult` whose `document.metadata` has passed the allowlist. The
 * label is reduced to its NAME (`sensitivityLabel`): its id and URL flag are
 * internal.
 */
export type SanitizedRetrievalResult = Omit<RetrievalResult, "document"> & {
  document: Omit<RetrievalResult["document"], "metadata" | "label"> & {
    metadata: ExposedMetadata;
    sensitivityLabel?: string;
  };
};

/**
 * Apply the metadata allowlist to a single `RetrievalResult`'s
 * `document.metadata`, leaving every other field (text, scores, ids, chunk
 * locator, url) untouched. Pure — returns a new result, does not mutate input.
 */
export function sanitizeRetrievalResult(
  result: RetrievalResult,
): SanitizedRetrievalResult {
  // `document.url` is a SECOND carrier of `metadata.url` -- assembled in
  // `hybridSearch` straight from it -- and is not an entry in
  // EXPOSABLE_METADATA_FIELDS, so the allowlist never reached it. Gating only
  // the metadata copy would withhold the field nobody reads and keep exposing
  // the one every citation renders.
  const { url: _sourceUrl, label, ...documentWithoutUrl } = result.document;
  const urlExposable = isSourceUrlExposable(label);
  return {
    ...result,
    document: {
      ...documentWithoutUrl,
      ...(urlExposable && _sourceUrl !== undefined ? { url: _sourceUrl } : {}),
      ...(label ? { sensitivityLabel: label.name } : {}),
      metadata: sanitizeMetadata(result.document.metadata, label),
    },
  };
}

/** Convenience: sanitize an array of retrieval results. */
export function sanitizeRetrievalResults(
  results: RetrievalResult[],
): SanitizedRetrievalResult[] {
  return results.map(sanitizeRetrievalResult);
}
