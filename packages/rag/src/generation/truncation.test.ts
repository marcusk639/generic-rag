import { describe, expect, it, vi } from "vitest";
import type { RetrievalResult } from "@rag/core";
import { EgressPolicy, GenerationIncompleteError } from "@rag/core";
import {
  ClaudeGenerator,
  GeminiGenerator,
  CONTENT_FILTER_NOTICE,
  OpenAIGenerator,
  TRUNCATION_NOTICE,
} from "./generator.js";
import { NATIVE_SYSTEM_PROMPT } from "../prompts/compose.js";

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

const base = {
  apiKey: "k",
  model: "m",
  egressPolicy: new EgressPolicy([
    "generativelanguage.googleapis.com",
    "api.openai.com",
    "api.anthropic.com",
  ]),
  sensitivePolicy: "warn" as const,
};

/** Reach the SDK client a generator wraps, to stub its network call. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = (gen: unknown): any => (gen as { client: unknown }).client;

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const t of stream) out += t;
  return out;
}

describe("Gemini truncation", () => {
  it("appends the truncation notice and reports it when finishReason is MAX_TOKENS", async () => {
    const onTruncated = vi.fn();
    const gen = new GeminiGenerator({ ...base, onTruncated });
    client(gen).models.generateContent = vi.fn().mockResolvedValue({
      text: "1. Create the record [1]",
      candidates: [{ finishReason: "MAX_TOKENS" }],
    });

    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);

    expect(r.answer).toBe(`1. Create the record [1]${TRUNCATION_NOTICE}`);
    expect(onTruncated).toHaveBeenCalledTimes(1);
  });

  it("leaves a normally finished answer alone", async () => {
    const onTruncated = vi.fn();
    const gen = new GeminiGenerator({ ...base, onTruncated });
    client(gen).models.generateContent = vi.fn().mockResolvedValue({
      text: "done [1]",
      candidates: [{ finishReason: "STOP" }],
    });
    expect((await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).answer).toBe(
      "done [1]",
    );
    expect(onTruncated).not.toHaveBeenCalled();
  });

  it("streams the notice after the last token when the stream ends on MAX_TOKENS", async () => {
    const gen = new GeminiGenerator(base);
    client(gen).models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield { text: "part one ", candidates: [{}] };
        yield {
          text: "part two",
          candidates: [{ finishReason: "MAX_TOKENS" }],
        };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`part one part two${TRUNCATION_NOTICE}`);
  });

  it("sends an explicit thinking budget when one is configured", async () => {
    const gen = new GeminiGenerator({ ...base, thinkingBudget: 512 });
    const generateContent = vi
      .fn()
      .mockResolvedValue({ text: "x", candidates: [{ finishReason: "STOP" }] });
    client(gen).models.generateContent = generateContent;
    await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(generateContent.mock.calls[0]?.[0].config.thinkingConfig).toEqual({
      thinkingBudget: 512,
    });
  });
});

describe("OpenAI truncation", () => {
  it("appends the notice when finish_reason is length", async () => {
    const gen = new OpenAIGenerator(base);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: "partial" }, finish_reason: "length" }],
    });
    expect((await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).answer).toBe(
      `partial${TRUNCATION_NOTICE}`,
    );
  });

  it("streams the notice when a chunk reports finish_reason length", async () => {
    const gen = new OpenAIGenerator(base);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: "partial" } }] };
        yield { choices: [{ delta: {}, finish_reason: "length" }] };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`partial${TRUNCATION_NOTICE}`);
  });
});

describe("Claude truncation", () => {
  it("appends the notice when stop_reason is max_tokens", async () => {
    const gen = new ClaudeGenerator(base);
    client(gen).messages.create = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "partial" }],
      stop_reason: "max_tokens",
    });
    expect((await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).answer).toBe(
      `partial${TRUNCATION_NOTICE}`,
    );
  });

  it("streams the notice when the message_delta stop_reason is max_tokens", async () => {
    const gen = new ClaudeGenerator(base);
    client(gen).messages.stream = vi.fn().mockReturnValue(
      (async function* () {
        yield {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "partial" },
        };
        yield { type: "message_delta", delta: { stop_reason: "max_tokens" } };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`partial${TRUNCATION_NOTICE}`);
  });
});

describe("Generator.complete — bare prompt for auxiliary calls", () => {
  it("gemini: sends the prompt with no QA system prompt and returns the text", async () => {
    const gen = new GeminiGenerator(base);
    const generateContent = vi
      .fn()
      .mockResolvedValue({ text: " rewritten ", candidates: [{}] });
    client(gen).models.generateContent = generateContent;
    expect(await gen.complete("rewrite this")).toBe(" rewritten ");
    const req = generateContent.mock.calls[0]?.[0];
    expect(req.contents).toBe("rewrite this");
    expect(req.config?.systemInstruction).toBeUndefined();
  });

  it("openai: single user message, no system prompt", async () => {
    const gen = new OpenAIGenerator(base);
    const create = vi
      .fn()
      .mockResolvedValue({ choices: [{ message: { content: "out" } }] });
    client(gen).chat.completions.create = create;
    expect(await gen.complete("p")).toBe("out");
    expect(create.mock.calls[0]?.[0].messages).toEqual([
      { role: "user", content: "p" },
    ]);
  });

  it("claude: text blocks only, no system prompt", async () => {
    const gen = new ClaudeGenerator(base);
    const create = vi.fn().mockResolvedValue({
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "out" },
      ],
    });
    client(gen).messages.create = create;
    expect(await gen.complete("p")).toBe("out");
    expect(create.mock.calls[0]?.[0].system).toBeUndefined();
  });

  it("applies the sensitive-data pre-flight: an identifier in the prompt blocks before any provider call", async () => {
    for (const Gen of [GeminiGenerator, OpenAIGenerator, ClaudeGenerator]) {
      const gen = new Gen(base);
      const spy = vi.fn();
      const c = client(gen);
      if (c.models) c.models.generateContent = spy;
      if (c.chat) c.chat.completions.create = spy;
      if (c.messages) c.messages.create = spy;
      await expect(gen.complete("SSN 123-45-6789")).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    }
  });
});

describe("Gemini stream cancellation", () => {
  it("aborts the provider request when the consumer stops reading early", async () => {
    const gen = new GeminiGenerator(base);
    let signal: AbortSignal | undefined;
    client(gen).models.generateContentStream = vi.fn(
      async (req: { config: { abortSignal?: AbortSignal } }) => {
        signal = req.config.abortSignal;
        return (async function* () {
          yield { text: "one ", candidates: [{}] };
          yield { text: "two", candidates: [{}] };
        })();
      },
    );

    for await (const _ of gen.answerStream(
      "q",
      CONTEXT,
      NATIVE_SYSTEM_PROMPT,
    )) {
      break;
    }

    expect(signal?.aborted).toBe(true);
  });

  it("does not abort a stream that completed normally", async () => {
    const gen = new GeminiGenerator(base);
    let signal: AbortSignal | undefined;
    client(gen).models.generateContentStream = vi.fn(
      async (req: { config: { abortSignal?: AbortSignal } }) => {
        signal = req.config.abortSignal;
        return (async function* () {
          yield { text: "done", candidates: [{ finishReason: "STOP" }] };
        })();
      },
    );
    await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT));
    expect(signal?.aborted).toBe(false);
  });
});

// A stream that stops with no finish signal (a dropped connection the SDK
// reads as a clean EOF) used to return its partial text as a finished answer.
describe("stream that ends without a finish signal", () => {
  async function failure(stream: AsyncIterable<string>): Promise<unknown> {
    try {
      await collect(stream);
    } catch (err) {
      return err;
    }
    throw new Error("expected the stream to throw");
  }

  it("gemini: throws GENERATION_INCOMPLETE when no chunk carries a finishReason", async () => {
    const gen = new GeminiGenerator(base);
    client(gen).models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield { text: "Step 1. ", candidates: [{}] };
        yield { text: "Step 2", candidates: [{}] };
      })(),
    );
    const err = await failure(
      gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT),
    );
    expect(err).toBeInstanceOf(GenerationIncompleteError);
    expect((err as GenerationIncompleteError).code).toBe(
      "GENERATION_INCOMPLETE",
    );
  });

  it("openai: throws GENERATION_INCOMPLETE when no chunk carries a finish_reason", async () => {
    const gen = new OpenAIGenerator(base);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: "Step 1. " } }] };
        yield {
          choices: [{ delta: { content: "Step 2" }, finish_reason: null }],
        };
      })(),
    );
    expect(
      await failure(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBeInstanceOf(GenerationIncompleteError);
  });

  it("claude: throws GENERATION_INCOMPLETE when no message_delta carries a stop_reason", async () => {
    const gen = new ClaudeGenerator(base);
    client(gen).messages.stream = vi.fn().mockReturnValue(
      (async function* () {
        yield { type: "message_start", message: {} };
        yield {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "Step 1. Step 2" },
        };
      })(),
    );
    expect(
      await failure(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBeInstanceOf(GenerationIncompleteError);
  });

  it("gemini: a blocked prompt is a reported end, not an incomplete stream", async () => {
    const gen = new GeminiGenerator(base);
    client(gen).models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield { promptFeedback: { blockReason: "SAFETY" } };
      })(),
    );
    // No GENERATION_INCOMPLETE; the only output is the safety-stop notice
    // (safety-stop.test.ts), not an empty answer that reads as complete.
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(CONTENT_FILTER_NOTICE);
  });

  it("each provider still returns a stream that does finish", async () => {
    const gemini = new GeminiGenerator(base);
    client(gemini).models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield { text: "a", candidates: [{}] };
        yield { text: "b", candidates: [{ finishReason: "STOP" }] };
      })(),
    );
    const openai = new OpenAIGenerator(base);
    client(openai).chat.completions.create = vi.fn().mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: "a" } }] };
        yield { choices: [{ delta: { content: "b" }, finish_reason: "stop" }] };
      })(),
    );
    const claude = new ClaudeGenerator(base);
    client(claude).messages.stream = vi.fn().mockReturnValue(
      (async function* () {
        yield {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "ab" },
        };
        yield { type: "message_delta", delta: { stop_reason: "end_turn" } };
        yield { type: "message_stop" };
      })(),
    );
    for (const gen of [gemini, openai, claude]) {
      expect(
        await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
      ).toBe("ab");
    }
  });
});
