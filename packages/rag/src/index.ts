// Embeddings
export { GeminiEmbeddingProvider } from "./embeddings/gemini.js";
export { OpenAIEmbeddingProvider } from "./embeddings/openai.js";
export { AzureOpenAIEmbeddingProvider } from "./embeddings/azure-openai.js";
export { createEmbeddingProvider } from "./embeddings/factory.js";
export { withQuerySensitiveScreen } from "./embeddings/query-sensitive-screen.js";
// Azure managed identity (the runtime's startup token probe uses it)
export { managedIdentityToken } from "./azure-identity.js";

// Parser client (calls the Python sidecar)
export { HttpParserClient } from "./parser/parser-client.js";

// Chunking
export {
  MarkdownChunker,
  type MarkdownChunkerOptions,
} from "./chunking/markdown-chunker.js";
export {
  TableChunker,
  type TableChunkerOptions,
  type TableChunkInput,
} from "./chunking/table-chunker.js";
export {
  CompositeChunker,
  type CompositeChunkerOptions,
} from "./chunking/composite-chunker.js";
export {
  MAX_EMBEDDING_TOKENS,
  clampToTokenLimit,
} from "./chunking/token-clamp.js";

// Object storage (originals for downloadable citations)
export { S3ObjectStore } from "./storage/s3-object-store.js";
export { AzureBlobObjectStore } from "./storage/azure-blob-object-store.js";
export { createObjectStore, documentStorageKey } from "./storage/factory.js";

// Audit-log shipping (off-host sink for audit_log rows)
export { HttpWebhookAuditLogSink } from "./audit-sink/http-webhook.js";
export { createAuditLogSink } from "./audit-sink/factory.js";

// Content scanning (Layer 1.5 — semantic ingestion-time content safety)
export {
  OllamaContentScanner,
  createContentScanner,
  type ContentScanConfig,
} from "./content-scanning/ollama-scanner.js";

// Retrieval
export { Retriever } from "./retrieval/retriever.js";
export {
  HttpCrossEncoderReranker,
  createReranker,
} from "./retrieval/reranker.js";

// Conversation (follow-up condensation for retrieval)
export {
  buildContextualizePrompt,
  contextualizeQuestion,
  type ContextualizeOptions,
  type ConversationTurn,
} from "./retrieval/contextualize.js";

// Generation
export {
  screenGenerationContext,
  screenPassages,
  screenQuery,
  type DroppedContext,
  type ScreenedPassages,
  type ScreenedSubject,
  type ScreenQueryOptions,
} from "./generation/screen-context.js";
export {
  GeminiGenerator,
  OpenAIGenerator,
  createGenerator,
  type AzureGenerationSettings,
  type GeneratorProvider,
  buildCitations,
  filterCitationsToAnswer,
  findInvalidCitations,
  TRUNCATION_NOTICE,
  CONTENT_FILTER_NOTICE,
  type Generator,
  type Citation,
  type GenerationResult,
  type SensitivePolicy,
} from "./generation/generator.js";
export {
  AzureOpenAIGenerator,
  type AzureOpenAIGeneratorOptions,
} from "./generation/azure-openai-generator.js";

// System prompt composition (native, or with a consumer prompt)
export {
  composeSystemPrompt,
  NATIVE_SYSTEM_PROMPT,
  PROMPT_BUNDLE_VERSION,
  type ConsumerPromptInput,
  type ConsumerPromptMode,
  type SourcePromptInput,
} from "./prompts/compose.js";
export type { ComposedSystemPrompt } from "@rag/core";

// Claim extraction (corpus-grounded eval)
export {
  verifyClaim,
  verifyClaims,
  MATCH_RUNGS,
  type MatchRung,
  type VerifiedClaim,
  type RejectedClaim,
  type ClaimVerification,
  type VerificationReport,
} from "./extraction/claim-verification.js";
export {
  extractClaims,
  CLAIM_EXTRACTION_PROMPT,
  type CompleteFn,
  type ExtractedClaim,
  type ExtractionResult,
  type ExtractDocumentInput,
} from "./extraction/claim-extractor.js";
export {
  corpusFingerprint,
  evaluateExtractionGate,
  type ScreenState,
  type ScreenSignoff,
  type GateResult,
} from "./extraction/screen-gate.js";
