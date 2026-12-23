import type {
  AzureCloud,
  Config,
  EmbeddingProvider,
  SensitivePatternSetName,
} from "@rag/core";
import {
  azureEndpoints,
  ComplianceError,
  DEFAULT_AZURE_APPROVAL_FILE,
  EgressPolicy,
  ValidationError,
  azureApprovalRecordSchema,
  checkAzureApproval,
  readAzureApprovalRecord,
} from "@rag/core";
import {
  AzureOpenAIEmbeddingProvider,
  type AzureOpenAIAuth,
} from "./azure-openai.js";
import { managedIdentityToken } from "../azure-identity.js";
import { withQuerySensitiveScreen } from "./query-sensitive-screen.js";
import { GeminiEmbeddingProvider } from "./gemini.js";
import { LocalEmbeddingProvider } from "./local.js";
import { OpenAIEmbeddingProvider } from "./openai.js";

/**
 * Build the configured embedding provider. Centralizing this here means apps
 * never `new GeminiEmbeddingProvider()` directly — they pass the config and
 * get back the right implementation.
 *
 * Adding a new provider:
 *   1. Implement `EmbeddingProvider` in a new file under embeddings/
 *   2. Add a case here
 *   3. Add its enum value to Config in packages/core/src/config.ts
 */
export function createEmbeddingProvider(
  cfg: Config["embedding"],
  opts?: {
    egressPolicy?: EgressPolicy;
    complianceMode?: "none" | "strict";
    /** Reads the Azure vendor approval record (strict only). */
    readApproval?: (path: string) => unknown;
    now?: () => Date;
    /**
     * Receives non-fatal warnings: approval warnings (e.g. review due soon)
     * and, outside strict mode, azure-openai's once-per-provider notice that
     * the response model differs from the configured one.
     */
    warn?: (message: string) => void;
    /**
     * The deployment's sensitive-data pattern sets
     * (`config.sensitivePatternSets`). The strict query screen uses
     * them; omitted → identifiers only.
     */
    sensitivePatternSets?: readonly SensitivePatternSetName[];
    /** AZURE_CLOUD (`config.cloud.azure`): the token scope and approved regions. */
    azureCloud?: AzureCloud;
  },
): EmbeddingProvider {
  const strictMode = opts?.complianceMode === "strict";
  const azureCloud = opts?.azureCloud ?? "public";

  // Finding 3: compliance-mode hard gate — restricted data must never leave the process.
  // `azure-openai` is the one hosted provider allowed, and only through the
  // approval-record gate below.
  if (
    strictMode &&
    cfg.provider !== "local" &&
    cfg.provider !== "azure-openai"
  ) {
    throw new ComplianceError(
      `COMPLIANCE_MODE=strict requires EMBEDDING_PROVIDER=local or ` +
        `azure-openai (with a passing approval record), ` +
        `but provider is "${cfg.provider}". ` +
        `Sending embeddings to an external API would disclose restricted data.`,
    );
  }

  switch (cfg.provider) {
    case "gemini":
      if (!cfg.apiKey)
        throw new ValidationError(
          "GEMINI_API_KEY required for gemini provider",
        );
      return new GeminiEmbeddingProvider({
        apiKey: cfg.apiKey,
        model: cfg.model,
        dimensions: cfg.dimensions,
        maxRetries: cfg.maxRetries,
        requestsPerMinute: cfg.requestsPerMinute,
        egressPolicy: opts?.egressPolicy,
      });
    case "openai":
      if (!cfg.apiKey)
        throw new ValidationError(
          "OPENAI_API_KEY required for openai provider",
        );
      return new OpenAIEmbeddingProvider({
        apiKey: cfg.apiKey,
        model: cfg.model,
        dimensions: cfg.dimensions,
        maxRetries: cfg.maxRetries,
        requestsPerMinute: cfg.requestsPerMinute,
        egressPolicy: opts?.egressPolicy,
      });
    case "local":
      // No API key required — all inference runs on-process via ONNX.
      // No restricted-data egress for embeddings: inference stays on-process.
      //
      // `complianceMode` is threaded even though this is the provider the gate
      // above permits: it is inference that has no egress, while loading the
      // weights is an outbound fetch to huggingface.co that nothing gated.
      // The provider turns it into the library's own offline switch — there is
      // no `egressPolicy` here because @huggingface/transformers calls the
      // global `fetch` and accepts no custom one.
      return new LocalEmbeddingProvider({
        model: cfg.model,
        dimensions: cfg.dimensions,
        complianceMode: opts?.complianceMode,
      });
    case "azure-openai": {
      const managedIdentity = cfg.azure?.auth === "managed-identity";
      if (!managedIdentity && !cfg.apiKey)
        throw new ValidationError(
          "AZURE_OPENAI_API_KEY required for azure-openai provider",
        );
      if (!cfg.azure)
        throw new ValidationError(
          "Azure OpenAI settings (AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_EMBEDDING_DEPLOYMENT, " +
            "AZURE_OPENAI_REGION, ...) required for azure-openai provider",
        );
      const auth: AzureOpenAIAuth = managedIdentity
        ? {
            kind: "token",
            getToken: managedIdentityToken(
              cfg.azure.managedIdentityClientId,
              azureEndpoints(azureCloud).cognitiveServicesScope,
            ),
          }
        : { kind: "api-key", apiKey: cfg.apiKey! };
      const build = (expectedResponseModel?: string) =>
        new AzureOpenAIEmbeddingProvider({
          auth,
          endpoint: cfg.azure!.endpoint,
          deployment: cfg.azure!.deployment,
          apiVersion: cfg.azure!.apiVersion,
          model: cfg.model,
          dimensions: cfg.dimensions,
          expectedResponseModel,
          // Outside strict mode a differing response model warns once here;
          // under strict mode `expectedResponseModel` makes it a hard error.
          ...(opts?.warn ? { warn: opts.warn } : {}),
          maxRetries: cfg.maxRetries,
          requestsPerMinute: cfg.requestsPerMinute,
          egressPolicy: opts?.egressPolicy,
        });
      if (!strictMode) return build();

      // strict: hosted embedding runs only with a passing approval
      // record. Any read/validation failure throws; there is no fallback.
      const record = (opts?.readApproval ?? readAzureApprovalRecord)(
        cfg.azure.approvalFile ?? DEFAULT_AZURE_APPROVAL_FILE,
      );
      const { warnings } = checkAzureApproval(
        record,
        cfg,
        (opts?.now ?? (() => new Date()))(),
        azureCloud,
      );
      for (const w of warnings) opts?.warn?.(w);
      const approved = azureApprovalRecordSchema.parse(record);
      return withQuerySensitiveScreen(
        build(approved.responseModel ?? approved.model),
        opts?.sensitivePatternSets,
      );
    }
  }
}
