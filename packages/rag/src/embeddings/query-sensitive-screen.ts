import {
  ComplianceError,
  scanForSensitiveData,
  type Embedding,
  type EmbeddingProvider,
  type SensitivePatternSetName,
} from "@rag/core";

/**
 * Wrap a hosted embedder so query text containing sensitive data never leaves
 * the process. Applied only under `COMPLIANCE_MODE=strict` (to
 * azure-openai, the one hosted embedder that mode permits). Any detected
 * pattern in the deployment's configured sets (`patternSets`, i.e.
 * `config.sensitivePatternSets`; the always-on identifier set is included
 * regardless) blocks. The screen is independent of
 * `GENERATION_SENSITIVE_POLICY`, which governs only the generation prompt.
 * Every search/ask question passes through `embedQuery` before it is
 * embedded. Documents are screened at ingestion, so `embed`/`embedBatch` pass
 * through unchanged.
 *
 * Always defines `embedQuery`: the retriever prefers it when present, and the
 * wrapper must be on the query path even if `inner` has none.
 */
export function withQuerySensitiveScreen(
  inner: EmbeddingProvider,
  patternSets?: readonly SensitivePatternSetName[],
): EmbeddingProvider {
  return {
    name: inner.name,
    model: inner.model,
    dimensions: inner.dimensions,
    embed: (text) => inner.embed(text),
    embedBatch: (texts) => inner.embedBatch(texts),
    async embedQuery(text: string): Promise<Embedding> {
      const { detected, patterns } = scanForSensitiveData(text, patternSets);
      if (detected) {
        // Labels only; never echo the matched text.
        throw new ComplianceError(
          `Sensitive data detected in the question (patterns: ${patterns.join(", ")}). ` +
            "Remove personal identifiers from the question and ask again.",
        );
      }
      return inner.embedQuery ? inner.embedQuery(text) : inner.embed(text);
    },
  };
}
