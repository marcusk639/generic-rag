import { AzureOpenAI } from "openai";
import {
  DEFAULT_AZURE_APPROVAL_FILE,
  EgressPolicy,
  azureEndpoints,
  checkAzureGenerationApproval,
  egressSafeFetch,
  readAzureApprovalRecord,
} from "@rag/core";
import type {
  AzureCloud,
  ComposedSystemPrompt,
  GenerationResult,
  Generator,
  RetrievalResult,
} from "@rag/core";
import type { AzureOpenAIAuth } from "../embeddings/azure-openai.js";
import { managedIdentityToken } from "../azure-identity.js";
import {
  answerPrompt,
  preFlightOrThrow,
  screenContext,
  type GeneratorOptions,
} from "./generator-shared.js";
import { chatAnswer, chatAnswerStream } from "./openai-chat.js";

/**
 * Options for the Azure OpenAI generator. `apiKey`/`baseURL` from the shared
 * options are replaced by `auth` and `endpoint`: the host is the operator's own
 * Azure resource, and authentication is either its key or an Entra token.
 * `thinkingBudget` is Gemini-only and has no meaning here.
 */
export type AzureOpenAIGeneratorOptions = Omit<
  GeneratorOptions,
  "apiKey" | "baseURL" | "thinkingBudget"
> & {
  auth: AzureOpenAIAuth;
  /** `https://<resource>.openai.azure.com` — scheme and host only. */
  endpoint: string;
  /** The chat model's deployment name on that resource. */
  deployment: string;
  apiVersion: string;
};

function invalid(message: string): Error {
  return new Error(`Azure OpenAI generation: ${message}`);
}

/**
 * Answer generation against an Azure OpenAI chat deployment.
 *
 * Requests carry `max_completion_tokens` and no sampling parameters. The
 * GPT-5 series (reasoning models) rejects `temperature` and `max_tokens`
 * outright, and every chat model the deployment targets accepts this shape, so
 * one request form serves all of them. Grounding is enforced by the system
 * prompt, not by temperature. For reasoning models the ceiling also covers
 * reasoning tokens, so `GENERATION_MAX_OUTPUT_TOKENS` must leave room for them.
 *
 * Error messages name settings only, never the endpoint, key, or prompt.
 */
export class AzureOpenAIGenerator implements Generator {
  private readonly client: AzureOpenAI;
  private readonly _egressPolicy: EgressPolicy;
  /** The one host the client contacts; the egress pre-flight checks this same string. */
  private readonly baseUrl: string;

  constructor(private readonly opts: AzureOpenAIGeneratorOptions) {
    if (opts.auth.kind === "api-key" && !opts.auth.apiKey) {
      throw invalid("apiKey is required in api-key mode");
    }
    for (const key of ["endpoint", "deployment", "apiVersion"] as const) {
      if (!opts[key]) throw invalid(`${key} is required`);
    }
    let httpsEndpoint = false;
    try {
      httpsEndpoint = new URL(opts.endpoint).protocol === "https:";
    } catch {
      httpsEndpoint = false;
    }
    if (!httpsEndpoint) throw invalid("endpoint must be an https URL");

    this.baseUrl = `${opts.endpoint.replace(/\/+$/, "")}/openai`;
    // Every option is explicit so the SDK reads none of AZURE_OPENAI_ENDPOINT,
    // OPENAI_BASE_URL, AZURE_OPENAI_API_KEY, OPENAI_LOG, OPENAI_ORG_ID or
    // OPENAI_PROJECT_ID from the environment — see the identical construction
    // in embeddings/azure-openai.ts for each reason. In token mode apiKey is ""
    // because the SDK forbids a key beside azureADTokenProvider.
    this.client = new AzureOpenAI({
      baseURL: this.baseUrl,
      ...(opts.auth.kind === "api-key"
        ? { apiKey: opts.auth.apiKey }
        : { apiKey: "", azureADTokenProvider: opts.auth.getToken }),
      apiVersion: opts.apiVersion,
      deployment: opts.deployment,
      logLevel: "warn",
      organization: null,
      project: null,
      // Always wrapped, even when a fetch is injected, so redirects are refused.
      fetch: egressSafeFetch(
        opts.fetch ?? globalThis.fetch,
      ) as unknown as AzureOpenAI["fetch"],
    });
    this._egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
  }

  private preFlight(text: string): Promise<void> {
    return preFlightOrThrow(this.opts, this._egressPolicy, this.baseUrl, text);
  }

  /** `max_completion_tokens` only when a ceiling is configured. */
  private ceiling(): { max_completion_tokens?: number } {
    return this.opts.maxOutputTokens !== undefined
      ? { max_completion_tokens: this.opts.maxOutputTokens }
      : {};
  }

  async complete(prompt: string): Promise<string> {
    await this.preFlight(prompt);
    const response = await this.client.chat.completions.create({
      model: this.opts.model,
      messages: [{ role: "user", content: prompt }],
    });
    return response.choices[0]?.message.content ?? "";
  }

  screen(
    question: string,
    context: RetrievalResult[],
  ): Promise<RetrievalResult[]> {
    return screenContext(this.opts, question, context);
  }

  async answer(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): Promise<GenerationResult> {
    const prompt = await answerPrompt(question, context, systemPrompt, (text) =>
      this.preFlight(text),
    );
    return chatAnswer(
      () =>
        this.client.chat.completions.create({
          model: this.opts.model,
          ...this.ceiling(),
          messages: [
            { role: "system", content: systemPrompt.text },
            { role: "user", content: prompt },
          ],
        }),
      this.opts,
    );
  }

  async *answerStream(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): AsyncIterable<string> {
    const prompt = await answerPrompt(question, context, systemPrompt, (text) =>
      this.preFlight(text),
    );
    yield* chatAnswerStream(
      () =>
        this.client.chat.completions.create({
          model: this.opts.model,
          ...this.ceiling(),
          stream: true,
          messages: [
            { role: "system", content: systemPrompt.text },
            { role: "user", content: prompt },
          ],
        }),
      this.opts,
    );
  }
}

/**
 * Azure OpenAI connection settings, shaped like `config.generation.azure`.
 * The factory turns `auth` into a key or a managed-identity token source.
 */
export interface AzureGenerationSettings {
  endpoint: string;
  deployment: string;
  apiVersion: string;
  auth: "api-key" | "managed-identity";
  managedIdentityClientId?: string | undefined;
  /** Vendor approval record path; default DEFAULT_AZURE_APPROVAL_FILE. */
  approvalFile?: string | undefined;
}

/** The strict gate's inputs; seams are injectable for tests. */
export interface AzureGenerationCompliance {
  complianceMode?: "none" | "strict";
  /** Reads the vendor approval record (strict only). */
  readApproval?: (path: string) => unknown;
  now?: () => Date;
  /** Receives non-fatal approval warnings (e.g. review due soon). */
  warn?: (message: string) => void;
  /** AZURE_CLOUD (`config.cloud.azure`): the token scope and approved regions. */
  azureCloud?: AzureCloud;
}

/**
 * `createGenerator`'s azure-openai branch. Under COMPLIANCE_MODE=strict
 * the generator is built only when the vendor approval record's `generation`
 * block covers this deployment — the same gate azure-openai embeddings pass,
 * since generation receives the full retrieved context. Any read or
 * validation failure throws; there is no fallback.
 */
export function buildAzureOpenAIGenerator(
  opts: GeneratorOptions,
  azure: AzureGenerationSettings | undefined,
  compliance: AzureGenerationCompliance = {},
): AzureOpenAIGenerator {
  // The Azure resource IS the host; a second base URL would leave two
  // candidates for where prompts go. Fail loud rather than pick one.
  if (opts.baseURL) {
    throw new Error(
      "generation baseURL is not supported by the 'azure-openai' provider; " +
        "AZURE_OPENAI_ENDPOINT selects the host",
    );
  }
  if (!azure) {
    throw new Error(
      "GENERATION_PROVIDER=azure-openai requires AZURE_OPENAI_ENDPOINT, " +
        "AZURE_OPENAI_API_VERSION and a generation deployment",
    );
  }
  if (compliance.complianceMode === "strict") {
    const record = (compliance.readApproval ?? readAzureApprovalRecord)(
      azure.approvalFile ?? DEFAULT_AZURE_APPROVAL_FILE,
    );
    const { warnings } = checkAzureGenerationApproval(
      record,
      { model: opts.model, azure },
      (compliance.now ?? (() => new Date()))(),
      compliance.azureCloud ?? "public",
    );
    for (const w of warnings) compliance.warn?.(w);
  }
  const { apiKey, thinkingBudget: _gemini, baseURL: _none, ...shared } = opts;
  return new AzureOpenAIGenerator({
    ...shared,
    endpoint: azure.endpoint,
    deployment: azure.deployment,
    apiVersion: azure.apiVersion,
    auth:
      azure.auth === "managed-identity"
        ? {
            kind: "token",
            getToken: managedIdentityToken(
              azure.managedIdentityClientId,
              azureEndpoints(compliance.azureCloud ?? "public")
                .cognitiveServicesScope,
            ),
          }
        : { kind: "api-key", apiKey },
  });
}
