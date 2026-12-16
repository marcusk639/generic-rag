import { describe, expect, it, vi } from "vitest";
import { APIError, BadRequestError, RateLimitError } from "openai";
import type { RetrievalResult } from "@rag/core";
import { EgressPolicy, GenerationIncompleteError } from "@rag/core";
import { AzureOpenAIGenerator } from "./azure-openai-generator.js";
import {
  CONTENT_FILTER_NOTICE,
  OpenAIGenerator,
  TRUNCATION_NOTICE,
  type Generator,
} from "./generator.js";
import { NATIVE_SYSTEM_PROMPT } from "../prompts/compose.js";

/**
 * Behavior shared by the two chat-completions generators (Azure OpenAI and
 * OpenAI): a prompt rejected by the provider's content filter (HTTP 400,
 * `error.code === "content_filter"`) becomes the filter notice instead of a
 * generic failure, and an answer that "finished" with no text fails instead of
 * passing an empty string off as a complete answer.
 */

const CONTEXT = [
  {
    text: "File the welcome letter.",
    score: 1,
    denseScore: 1,
    sparseScore: 0,
    document: { id: "d", title: "SOP", sourceId: "s", metadata: {} },
    chunk: { id: "c", ordinal: 0, headingPath: [] },
  },
] as unknown as RetrievalResult[];

const NOTICE_ONLY = CONTENT_FILTER_NOTICE.trimStart();

/** Provider text that must never reach an error message or an answer. */
const PROVIDER_TEXT = "The response was filtered due to the prompt (secret-x)";

function callbacks() {
  return { onContentFiltered: vi.fn(), onTruncated: vi.fn() };
}

const shared = {
  model: "m",
  sensitivePolicy: "warn" as const,
};

const GENERATORS: Array<
  [string, (cb: ReturnType<typeof callbacks>) => Generator]
> = [
  [
    "AzureOpenAIGenerator",
    (cb) =>
      new AzureOpenAIGenerator({
        ...shared,
        ...cb,
        auth: { kind: "api-key", apiKey: "k" },
        endpoint: "https://r.openai.azure.com",
        deployment: "d",
        apiVersion: "2024-10-21",
        egressPolicy: new EgressPolicy(["r.openai.azure.com"]),
      }),
  ],
  [
    "OpenAIGenerator",
    (cb) =>
      new OpenAIGenerator({
        ...shared,
        ...cb,
        apiKey: "k",
        egressPolicy: new EgressPolicy(["api.openai.com"]),
      }),
  ],
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = (gen: unknown): any => (gen as { client: unknown }).client;

function stub(gen: Generator, impl: (...a: unknown[]) => unknown) {
  client(gen).chat.completions.create = vi.fn(impl);
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const t of stream) out += t;
  return out;
}

/** What the SDK throws for Azure's prompt filter: HTTP 400, code in the body. */
function promptFiltered(): BadRequestError {
  return new BadRequestError(
    400,
    { code: "content_filter", message: PROVIDER_TEXT, param: "prompt" },
    undefined,
    new Headers(),
  );
}

/** What the SDK's stream throws for an SSE `error` payload: no status. */
function streamFiltered(): APIError {
  return new APIError(
    undefined,
    { code: "content_filter", message: PROVIDER_TEXT },
    undefined,
    new Headers(),
  );
}

describe.each(GENERATORS)("%s prompt content filter", (_name, make) => {
  it("answer(): a filtered prompt returns the notice alone and calls back once", async () => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, () => Promise.reject(promptFiltered()));
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(NOTICE_ONLY);
    expect(cb.onContentFiltered).toHaveBeenCalledOnce();
    expect(cb.onTruncated).not.toHaveBeenCalled();
  });

  it("answerStream(): a filtered prompt at create time yields the notice alone", async () => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, () => Promise.reject(promptFiltered()));
    expect(
      await collect(gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(NOTICE_ONLY);
    expect(cb.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("answerStream(): a filter error while iterating appends the notice to the text so far", async () => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, async () =>
      (async function* () {
        yield { choices: [{ delta: { content: "Step 1" } }] };
        throw streamFiltered();
      })(),
    );
    expect(
      await collect(gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
    expect(cb.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("answerStream(): a filter error before any text yields the notice alone", async () => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, async () =>
      (async function* () {
        yield* [];
        throw streamFiltered();
      })(),
    );
    expect(
      await collect(gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(NOTICE_ONLY);
    expect(cb.onContentFiltered).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "another 400",
      () =>
        new BadRequestError(
          400,
          { code: "context_length_exceeded", message: PROVIDER_TEXT },
          undefined,
          new Headers(),
        ),
    ],
    [
      "a 429",
      () =>
        new RateLimitError(
          429,
          { code: "rate_limit_exceeded", message: PROVIDER_TEXT },
          undefined,
          new Headers(),
        ),
    ],
    ["a non-SDK error", () => new Error("socket hang up")],
  ])("rethrows %s unchanged on both paths", async (_label, makeErr) => {
    const cb = callbacks();
    const gen = make(cb);
    const err = makeErr();
    stub(gen, () => Promise.reject(err));
    await expect(gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).rejects.toBe(
      err,
    );
    await expect(
      collect(gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).rejects.toBe(err);
    stub(gen, async () =>
      (async function* () {
        yield { choices: [{ delta: { content: "Step 1" } }] };
        throw err;
      })(),
    );
    await expect(
      collect(gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).rejects.toBe(err);
    expect(cb.onContentFiltered).not.toHaveBeenCalled();
  });
});

describe.each(GENERATORS)("%s empty answer", (_name, make) => {
  it.each([
    [
      "stop with null content",
      { choices: [{ message: { content: null }, finish_reason: "stop" }] },
    ],
    [
      "stop with empty content",
      { choices: [{ message: { content: "" }, finish_reason: "stop" }] },
    ],
    [
      "stop with whitespace only",
      { choices: [{ message: { content: " \n " }, finish_reason: "stop" }] },
    ],
    ["no choices", { choices: [] }],
  ])("answer(): %s throws GenerationIncompleteError", async (_label, body) => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, () => Promise.resolve(body));
    const err = await gen
      .answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GenerationIncompleteError);
    expect((err as GenerationIncompleteError).code).toBe(
      "GENERATION_INCOMPLETE",
    );
    expect((err as Error).message).toMatch(/no answer text/);
    expect(cb.onContentFiltered).not.toHaveBeenCalled();
  });

  it("answer(): an empty truncated answer still gets the truncation notice", async () => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, () =>
      Promise.resolve({
        choices: [{ message: { content: null }, finish_reason: "length" }],
      }),
    );
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(TRUNCATION_NOTICE);
    expect(cb.onTruncated).toHaveBeenCalledOnce();
  });

  it("answerStream(): a stream that stops having yielded no text throws", async () => {
    const gen = make(callbacks());
    stub(gen, async () =>
      (async function* () {
        yield { choices: [{ delta: {}, finish_reason: "stop" }] };
      })(),
    );
    const err = await collect(
      gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GenerationIncompleteError);
    expect((err as Error).message).toMatch(/no answer text/);
  });

  it("answerStream(): an empty filtered stream yields the notice alone", async () => {
    const cb = callbacks();
    const gen = make(cb);
    stub(gen, async () =>
      (async function* () {
        yield { choices: [{ delta: {}, finish_reason: "content_filter" }] };
      })(),
    );
    expect(
      await collect(gen.answerStream!("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(NOTICE_ONLY);
    expect(cb.onContentFiltered).toHaveBeenCalledOnce();
  });
});
