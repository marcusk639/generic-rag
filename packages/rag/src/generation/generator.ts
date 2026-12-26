import Anthropic from "@anthropic-ai/sdk";
import { FinishReason, GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { EgressPolicy, egressSafeFetch } from "@rag/core";
import type {
  ComposedSystemPrompt,
  GenerationResult,
  Generator,
  RetrievalResult,
} from "@rag/core";
import {
  answerPrompt,
  assertStreamFinished,
  preFlightOrThrow,
  screenContext,
  answerWithFilterNotice,
  withContentFilterNotice,
  withTruncationNotice,
  type GeneratorOptions,
} from "./generator-shared.js";
import { chatAnswer, chatAnswerStream } from "./openai-chat.js";
import {
  buildAzureOpenAIGenerator,
  type AzureGenerationCompliance,
  type AzureGenerationSettings,
} from "./azure-openai-generator.js";

export type {
  AzureGenerationCompliance,
  AzureGenerationSettings,
} from "./azure-openai-generator.js";

export {
  buildCitations,
  buildPrompt,
  filterCitationsToAnswer,
  findInvalidCitations,
  groupContextByDocument,
  type ContextDocument,
} from "./prompt-context.js";

/**
 * The `Generator` / `GenerationResult` / `Citation` contracts live in `@rag/core` alongside
 * the other provider interfaces. Re-exported here so existing importers of
 * these types from `@rag/rag` keep compiling unchanged. The concrete provider
 * implementations and the `createGenerator` factory remain in this module.
 */
export type { Citation, Generator, GenerationResult } from "@rag/core";

/**
 * What the generation-time sensitive-data pre-flight does on a hit. The code
 * default is `block`; see the `sensitivePolicy` doc comment in
 * packages/core/src/config-schema.ts for why `warn` is often the right
 * explicit choice for an internal-procedure corpus — its contextual hits there
 * are false positives (a form number near a dollar figure inside a procedure
 * that explains how to review that form).
 */
export type { SensitivePolicy, DroppedContext } from "./screen-context.js";

export {
  CONTENT_FILTER_NOTICE,
  TRUNCATION_NOTICE,
  type GeneratorOptions,
} from "./generator-shared.js";

// ----------------------------------------------------------------------------
// Gemini generator
// ----------------------------------------------------------------------------

/**
 * Gemini finish reasons that mean a safety system stopped the answer, rather
 * than the model finishing or hitting its token limit. A prompt blocked
 * outright arrives as `promptFeedback.blockReason` with no candidates.
 */
const GEMINI_SAFETY_STOPS: ReadonlySet<string> = new Set([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
]);

/** The Gemini API host, and the only host `GeminiGenerator` may contact. */
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

/**
 * Why `baseURL` is refused rather than honored on the Gemini path.
 *
 * NOT because the SDK lacks the knob — `@google/genai` does expose
 * `httpOptions.baseUrl`. Self-hosted generation is supported through the
 * `openai` provider only, because that provider is a client for any
 * OpenAI-compatible server; one self-hosted path is easier to reason about
 * (and to keep honest) than two. Silently ignoring the setting would leave an
 * operator believing they were air-gapped while every prompt went to Google.
 */
const GEMINI_BASE_URL_REFUSAL =
  "generation baseURL is supported by the 'openai' provider only; " +
  "set GENERATION_PROVIDER=openai to use a self-hosted endpoint";

export class GeminiGenerator implements Generator {
  private client: GoogleGenAI;
  private readonly _egressPolicy: EgressPolicy;

  constructor(private readonly opts: GeneratorOptions) {
    // Enforced here rather than only in `createGenerator` — this class is
    // exported, so a direct `new GeminiGenerator({ baseURL })` would otherwise
    // drop the setting on the floor without a word.
    if (opts.baseURL) throw new Error(GEMINI_BASE_URL_REFUSAL);
    this.client = new GoogleGenAI({
      apiKey: opts.apiKey,
      // Passed explicitly, never omitted: the SDK falls back to
      // `GOOGLE_GEMINI_BASE_URL` when this key is absent, which would let an
      // environment variable redirect the client away from the very host
      // `preFlight` asserts against the allow-list.
      httpOptions: {
        baseUrl: GEMINI_BASE_URL,
        // NOTE: redirects are NOT refused on this path yet. HttpOptions exposes
        // no `redirect` option, so the allow-list validates the first hop only
        // for Gemini (see NO_REDIRECT_INIT in @rag/core). @google/genai 2.23+
        // added an `httpOptions.fetch` hook, so routing this client through
        // `egressSafeFetch` like the OpenAI/Anthropic paths is now possible but
        // not yet done.
      },
    });
    this._egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
  }

  private preFlight(text: string): Promise<void> {
    return preFlightOrThrow(
      this.opts,
      this._egressPolicy,
      GEMINI_BASE_URL,
      text,
    );
  }

  /**
   * Bare prompt in, text out — for auxiliary calls such as follow-up question
   * condensation. No QA system prompt, but the SAME sensitive-data + egress pre-flight
   * and the same configured client as generation, so an auxiliary call can
   * never become an ungoverned path to the provider.
   */
  async complete(prompt: string): Promise<string> {
    await this.preFlight(prompt);
    const response = await this.client.models.generateContent({
      model: this.opts.model,
      contents: prompt,
      config: { temperature: 0 },
    });
    return response.text ?? "";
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
    const response = await this.client.models.generateContent({
      model: this.opts.model,
      contents: prompt,
      config: this.config(systemPrompt),
    });

    const finishReason = response.candidates?.[0]?.finishReason;
    const filtered =
      (finishReason !== undefined && GEMINI_SAFETY_STOPS.has(finishReason)) ||
      Boolean(response.promptFeedback?.blockReason);
    const text = withTruncationNotice(
      response.text ?? "",
      finishReason === FinishReason.MAX_TOKENS,
      this.opts.onTruncated,
    );
    return {
      answer: answerWithFilterNotice(
        text,
        filtered,
        this.opts.onContentFiltered,
      ),
    };
  }

  private config(systemPrompt: ComposedSystemPrompt) {
    return {
      systemInstruction: systemPrompt.text,
      temperature: 0.2,
      maxOutputTokens: this.opts.maxOutputTokens,
      ...(this.opts.thinkingBudget !== undefined
        ? { thinkingConfig: { thinkingBudget: this.opts.thinkingBudget } }
        : {}),
    };
  }

  async *answerStream(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): AsyncIterable<string> {
    const prompt = await answerPrompt(question, context, systemPrompt, (text) =>
      this.preFlight(text),
    );
    // The Gemini SDK does not cancel its request when iteration stops early
    // (the OpenAI and Anthropic stream iterators do), so a consumer that goes
    // away — a closed browser tab — would leave the HTTP stream open until the
    // model finished. Abort it explicitly. Per the SDK, this is client-side:
    // tokens Google has already generated may still be billed.
    const controller = new AbortController();
    const stream = await this.client.models.generateContentStream({
      model: this.opts.model,
      contents: prompt,
      config: { ...this.config(systemPrompt), abortSignal: controller.signal },
    });
    let completed = false;
    try {
      let finished = false;
      let truncated = false;
      let filtered = false;
      for await (const chunk of stream) {
        const text = chunk.text;
        if (text) yield text;
        const finishReason = chunk.candidates?.[0]?.finishReason;
        // A blocked prompt ends with `blockReason` and no candidates: a
        // reported end, which `answer()` likewise marks as filtered.
        const blocked = Boolean(chunk.promptFeedback?.blockReason);
        if (finishReason || blocked) finished = true;
        if (finishReason === FinishReason.MAX_TOKENS) truncated = true;
        if (blocked || (finishReason && GEMINI_SAFETY_STOPS.has(finishReason)))
          filtered = true;
      }
      completed = true;
      assertStreamFinished(finished);
      if (truncated) {
        yield withTruncationNotice("", true, this.opts.onTruncated);
      }
      if (filtered) {
        yield withContentFilterNotice("", true, this.opts.onContentFiltered);
      }
    } finally {
      if (!completed) controller.abort();
    }
  }
}

// ----------------------------------------------------------------------------
// OpenAI generator
// ----------------------------------------------------------------------------
/**
 * The OpenAI SDK's own default base URL, restated here so it can be passed
 * explicitly rather than left to the SDK — see the constructor below. The
 * trailing `/v1` is the SDK's; `assertAllowed` compares hostnames, so the path
 * is irrelevant to the allow-list.
 */
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

export class OpenAIGenerator implements Generator {
  private client: OpenAI;
  private readonly _egressPolicy: EgressPolicy;
  /**
   * The host the client will actually contact. Computed once and used for both
   * the SDK client and the egress pre-flight so the two cannot diverge — the
   * whole point of the allow-list is that it vouches for the host being called.
   */
  private readonly effectiveBaseURL: string;

  constructor(private readonly opts: GeneratorOptions) {
    this.effectiveBaseURL = opts.baseURL ?? OPENAI_DEFAULT_BASE_URL;
    this.client = new OpenAI({
      apiKey: opts.apiKey,
      // Passed unconditionally, never conditionally spread. The SDK constructor
      // destructures `baseURL = readEnv("OPENAI_BASE_URL")`, so an ABSENT key is
      // not the same as the default — the environment variable wins, and the
      // client would call a host the pre-flight never checked while the
      // allow-list approved api.openai.com.
      baseURL: this.effectiveBaseURL,
      // Redirect-refusing by default (the allow-list only sees the first hop).
      // Injectable so tests can supply a transport: this SDK captures its own
      // `fetch`, so stubbing `globalThis.fetch` does not intercept it — which
      // is why this suite used to make real calls to api.openai.com.
      // Composed, NOT `opts.fetch ?? egressSafeFetch()`: an injected transport
      // must still refuse redirects, or the seam added for tests would be a way
      // to opt out of the guarantee this class exists to make.
      fetch: egressSafeFetch(opts.fetch) as unknown as OpenAI["fetch"],
    });
    this._egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
  }

  // The host actually being called. A literal here would have the allow-list
  // vouch for a host the client never contacts.
  private preFlight(text: string): Promise<void> {
    return preFlightOrThrow(
      this.opts,
      this._egressPolicy,
      this.effectiveBaseURL,
      text,
    );
  }

  /** Bare prompt in, text out, under the same pre-flight (see GeminiGenerator.complete). */
  async complete(prompt: string): Promise<string> {
    await this.preFlight(prompt);
    const response = await this.client.chat.completions.create({
      model: this.opts.model,
      temperature: 0,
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
          temperature: 0.2,
          max_tokens: this.opts.maxOutputTokens,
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
          temperature: 0.2,
          max_tokens: this.opts.maxOutputTokens,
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

// ----------------------------------------------------------------------------
// Claude (Anthropic) generator
// ----------------------------------------------------------------------------
/**
 * The Anthropic SDK's own default base URL, restated so it can be passed
 * explicitly rather than left to the SDK — the constructor comment below
 * explains why an absent key is not the same as the default.
 */
const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

/**
 * Claude stops that cut the answer short for lack of room: the output-token
 * ceiling, or the model's context window filling up mid-answer. `refusal` is
 * handled separately as a safety stop.
 */
function claudeTruncated(stopReason: string | null | undefined): boolean {
  return (
    stopReason === "max_tokens" ||
    stopReason === "model_context_window_exceeded"
  );
}

/**
 * Claude's answer ceiling when the caller does not pin one. The Anthropic API
 * REQUIRES `max_tokens` — there is no "model default" to fall back on, unlike
 * the OpenAI path where the field is optional and simply omitted. 16k keeps a
 * non-streaming request inside the SDK's HTTP timeout while leaving ample room
 * for a long procedural answer quoted near-verbatim, which this prompt asks for.
 */
const CLAUDE_DEFAULT_MAX_TOKENS = 16_000;

export class ClaudeGenerator implements Generator {
  private client: Anthropic;
  private readonly _egressPolicy: EgressPolicy;
  /** The host actually contacted — shared by the client and the pre-flight. */
  private readonly effectiveBaseURL: string;

  constructor(private readonly opts: GeneratorOptions) {
    this.effectiveBaseURL = opts.baseURL ?? ANTHROPIC_DEFAULT_BASE_URL;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      // Passed unconditionally for the same reason as the OpenAI client: the
      // SDK falls back to the ANTHROPIC_BASE_URL environment variable when this
      // key is absent, which would let an env var redirect the client away from
      // the host `preFlight` just checked against the allow-list.
      baseURL: this.effectiveBaseURL,
      // Composed, never `opts.fetch ?? …` — an injected transport must still
      // refuse redirects, or the test seam becomes a way to opt out of the
      // egress guarantee.
      fetch: egressSafeFetch(opts.fetch) as unknown as Anthropic["fetch"],
    });
    this._egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
  }

  private preFlight(text: string): Promise<void> {
    return preFlightOrThrow(
      this.opts,
      this._egressPolicy,
      this.effectiveBaseURL,
      text,
    );
  }

  /**
   * Request shape shared by both entry points.
   *
   * ⚠ Deliberately NO `temperature`. The other two providers in this module
   * both set `temperature: 0.2`, so copying either one is the obvious way to
   * extend this file — and on Claude 5-family models the sampling parameters
   * (`temperature`, `top_p`, `top_k`) were removed and now return a 400. The
   * failure would be total and immediate rather than subtle, but it is worth
   * naming here so nobody "restores consistency" with the neighbours.
   *
   * Thinking is left unconfigured on purpose: it is on by default for the
   * Claude 5 family, and `budget_tokens` — the shape most training data
   * recalls — is rejected outright by those models.
   */
  private request(
    prompt: string,
    systemPrompt: ComposedSystemPrompt,
  ): Anthropic.MessageCreateParamsNonStreaming {
    return {
      model: this.opts.model,
      max_tokens: this.opts.maxOutputTokens ?? CLAUDE_DEFAULT_MAX_TOKENS,
      system: systemPrompt.text,
      messages: [{ role: "user", content: prompt }],
    };
  }

  /** Bare prompt in, text out, under the same pre-flight (see GeminiGenerator.complete). */
  async complete(prompt: string): Promise<string> {
    await this.preFlight(prompt);
    // Thinking is on by default and spends this budget too, so it needs
    // headroom beyond the short rewrite itself.
    const response = await this.client.messages.create({
      model: this.opts.model,
      max_tokens: 4_096,
      messages: [{ role: "user", content: prompt }],
    });
    return response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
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
    const response = await this.client.messages.create(
      this.request(prompt, systemPrompt),
    );

    // `content` is a discriminated union of blocks. Concatenating only the
    // `text` blocks skips any thinking blocks rather than leaking reasoning
    // into an answer whose citations are an audit trail.
    const answer = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");

    const text = withTruncationNotice(
      answer,
      claudeTruncated(response.stop_reason),
      this.opts.onTruncated,
    );
    return {
      answer: answerWithFilterNotice(
        text,
        response.stop_reason === "refusal",
        this.opts.onContentFiltered,
      ),
    };
  }

  async *answerStream(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): AsyncIterable<string> {
    const prompt = await answerPrompt(question, context, systemPrompt, (text) =>
      this.preFlight(text),
    );
    const stream = this.client.messages.stream(
      this.request(prompt, systemPrompt),
    );
    // Iterate raw events and emit ONLY `text_delta`s. The stream also carries
    // `thinking_delta` blocks, and yielding those would put reasoning into an
    // answer whose citations are an audit trail — the SSE surface must carry
    // exactly what `answer()` would have returned.
    let finished = false;
    let truncated = false;
    let filtered = false;
    for await (const event of stream) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        yield event.delta.text;
      } else if (event.type === "message_delta") {
        const stopReason = event.delta.stop_reason;
        if (stopReason) finished = true;
        if (claudeTruncated(stopReason)) truncated = true;
        if (stopReason === "refusal") filtered = true;
      }
    }
    assertStreamFinished(finished);
    if (truncated) {
      yield withTruncationNotice("", true, this.opts.onTruncated);
    }
    if (filtered) {
      yield withContentFilterNotice("", true, this.opts.onContentFiltered);
    }
  }
}

// ----------------------------------------------------------------------------
// Factory
// ----------------------------------------------------------------------------
export type GeneratorProvider = "gemini" | "openai" | "claude" | "azure-openai";

export function createGenerator(
  opts: GeneratorOptions & {
    provider: GeneratorProvider;
    /** Required when `provider` is `azure-openai`; ignored otherwise. */
    azure?: AzureGenerationSettings;
  } & AzureGenerationCompliance,
): Generator {
  const {
    provider,
    azure,
    complianceMode,
    readApproval,
    now,
    warn,
    azureCloud,
    ...generatorOpts
  } = opts;
  switch (provider) {
    case "azure-openai":
      return buildAzureOpenAIGenerator(generatorOpts, azure, {
        complianceMode,
        readApproval,
        now,
        warn,
        azureCloud,
      });
    case "gemini":
      // Fail loud. NOT because the Google SDK lacks the knob — it exposes
      // `httpOptions.baseUrl` — but because self-hosted generation is supported
      // through the `openai` provider only, that provider being a client for any
      // OpenAI-compatible server. Accepting it here would leave an operator
      // believing they are self-hosted while every prompt goes to
      // generativelanguage.googleapis.com. See GEMINI_BASE_URL_REFUSAL, which
      // the constructor enforces for callers who bypass this factory.
      if (generatorOpts.baseURL) throw new Error(GEMINI_BASE_URL_REFUSAL);
      return new GeminiGenerator(generatorOpts);
    case "openai":
      return new OpenAIGenerator(generatorOpts);
    case "claude":
      return new ClaudeGenerator(generatorOpts);
  }
}
