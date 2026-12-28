import type {
  ComposedSystemPrompt,
  GenerationResult,
  Generator,
  RetrievalResult,
} from "@rag/core";

/**
 * Deterministic Generator for /ask specs.
 *
 *   - Returns an answer string that includes the first chunk's text verbatim
 *     so specs can assert on what landed in the model's context.
 *   - Cites like the real generators: one `[N]` per source DOCUMENT (in
 *     order of first appearance), not per chunk.
 *   - Records every call for later inspection, including the composed
 *     system prompt it was handed (so specs can assert which consumer prompt
 *     reached the model).
 */
export class FakeGenerator implements Generator {
  readonly calls: Array<{
    question: string;
    contextSize: number;
    contextTexts: string[];
    /** Document id of each context chunk, in order (ACL specs assert on it). */
    contextDocumentIds: string[];
    /** Source id of each context chunk, in order (knowledge-base specs). */
    contextSourceIds: string[];
    systemPrompt: ComposedSystemPrompt;
  }> = [];

  /** No screening: fixture context is synthetic and never carries sensitive data. */
  async screen(
    _question: string,
    context: RetrievalResult[],
  ): Promise<RetrievalResult[]> {
    return context;
  }

  async answer(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): Promise<GenerationResult> {
    this.calls.push({
      question,
      contextSize: context.length,
      contextTexts: context.map((c) => c.text),
      contextDocumentIds: context.map((c) => c.document.id),
      contextSourceIds: context.map((c) => c.document.sourceId),
      systemPrompt,
    });

    const head = context[0];
    const headPreview = head ? head.text.slice(0, 80) : "<no context>";
    const documents = new Set(context.map((r) => r.document.id));
    const markers = [...documents].map((_, i) => `[${i + 1}]`).join(" ");
    return { answer: `Q: ${question} | ctx#0: ${headPreview} ${markers}` };
  }

  async *answerStream(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): AsyncIterable<string> {
    // Reuse `answer`, emitted word-by-word so specs can assert incremental
    // delivery. Each word keeps a trailing space, so the streamed text is the
    // non-streamed answer plus one trailing space.
    const { answer } = await this.answer(question, context, systemPrompt);
    for (const word of answer.split(" ")) {
      yield word.length ? `${word} ` : word;
    }
  }
}
