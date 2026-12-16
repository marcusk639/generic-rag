import { describe, expect, it, vi } from "vitest";
import type { RetrievalResult } from "@rag/core";
import { EgressPolicy } from "@rag/core";
import {
  ClaudeGenerator,
  CONTENT_FILTER_NOTICE,
  GeminiGenerator,
  OpenAIGenerator,
  TRUNCATION_NOTICE,
} from "./generator.js";
import { NATIVE_SYSTEM_PROMPT } from "../prompts/compose.js";

/**
 * A provider-side safety stop (OpenAI `content_filter`, Gemini SAFETY/…/
 * blockReason, Claude `refusal`) must never pass as a complete answer: the
 * user gets a visible notice and the operator a callback, exactly as for
 * truncation. Before this, each generator checked only its token-limit stop.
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

function opts() {
  return {
    apiKey: "k",
    model: "m",
    egressPolicy: new EgressPolicy([
      "generativelanguage.googleapis.com",
      "api.openai.com",
      "api.anthropic.com",
    ]),
    sensitivePolicy: "warn" as const,
    onContentFiltered: vi.fn(),
    onTruncated: vi.fn(),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = (gen: unknown): any => (gen as { client: unknown }).client;

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const t of stream) out += t;
  return out;
}

const NOTICE_ONLY = CONTENT_FILTER_NOTICE.trimStart();

describe("OpenAI safety stop", () => {
  it("answer(): content_filter gets the notice and the callback", async () => {
    const o = opts();
    const gen = new OpenAIGenerator(o);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [
        { message: { content: "Step 1" }, finish_reason: "content_filter" },
      ],
    });
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
    expect(o.onTruncated).not.toHaveBeenCalled();
  });

  it("answer(): an empty filtered answer is the notice alone", async () => {
    const gen = new OpenAIGenerator(opts());
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [
        { message: { content: null }, finish_reason: "content_filter" },
      ],
    });
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(NOTICE_ONLY);
  });

  it("answerStream(): content_filter appends the notice", async () => {
    const o = opts();
    const gen = new OpenAIGenerator(o);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: "Step 1" } }] };
        yield { choices: [{ delta: {}, finish_reason: "content_filter" }] };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("leaves a normal stop alone", async () => {
    const o = opts();
    const gen = new OpenAIGenerator(o);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    });
    expect((await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).answer).toBe(
      "done",
    );
    expect(o.onContentFiltered).not.toHaveBeenCalled();
  });

  // Only a notice-only answer is trimmed: an answer opening with an indented
  // code block keeps its first-line indent, filtered or not.
  it.each([
    ["stop", "    code"],
    ["content_filter", `    code${CONTENT_FILTER_NOTICE}`],
  ])("answer(): keeps leading whitespace (%s)", async (finish, expected) => {
    const gen = new OpenAIGenerator(opts());
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: "    code" }, finish_reason: finish }],
    });
    expect((await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).answer).toBe(
      expected,
    );
  });
});

describe("Gemini safety stop", () => {
  it.each(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"])(
    "answer(): finishReason %s gets the notice and the callback",
    async (finishReason) => {
      const o = opts();
      const gen = new GeminiGenerator(o);
      client(gen).models.generateContent = vi.fn().mockResolvedValue({
        text: "Step 1",
        candidates: [{ finishReason }],
      });
      const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
      expect(r.answer).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
      expect(o.onContentFiltered).toHaveBeenCalledOnce();
    },
  );

  it("answer(): a blocked prompt (blockReason, no candidates) is the notice alone", async () => {
    const o = opts();
    const gen = new GeminiGenerator(o);
    client(gen).models.generateContent = vi.fn().mockResolvedValue({
      text: undefined,
      candidates: [],
      promptFeedback: { blockReason: "SAFETY" },
    });
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(NOTICE_ONLY);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("answerStream(): a SAFETY stop appends the notice", async () => {
    const o = opts();
    const gen = new GeminiGenerator(o);
    client(gen).models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield { text: "Step 1", candidates: [{}] };
        yield { text: "", candidates: [{ finishReason: "SAFETY" }] };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("answerStream(): a blocked prompt yields the notice", async () => {
    const o = opts();
    const gen = new GeminiGenerator(o);
    client(gen).models.generateContentStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield { text: undefined, promptFeedback: { blockReason: "SAFETY" } };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(CONTENT_FILTER_NOTICE);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("leaves a normal STOP alone", async () => {
    const o = opts();
    const gen = new GeminiGenerator(o);
    client(gen).models.generateContent = vi.fn().mockResolvedValue({
      text: "done",
      candidates: [{ finishReason: "STOP" }],
    });
    expect((await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT)).answer).toBe(
      "done",
    );
    expect(o.onContentFiltered).not.toHaveBeenCalled();
  });
});

describe("Claude safety stop", () => {
  it("answer(): refusal gets the notice and the callback", async () => {
    const o = opts();
    const gen = new ClaudeGenerator(o);
    client(gen).messages.create = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Step 1" }],
      stop_reason: "refusal",
    });
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("answerStream(): refusal appends the notice", async () => {
    const o = opts();
    const gen = new ClaudeGenerator(o);
    client(gen).messages.stream = vi.fn().mockReturnValue(
      (async function* () {
        yield {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "Step 1" },
        };
        yield { type: "message_delta", delta: { stop_reason: "refusal" } };
      })(),
    );
    expect(
      await collect(gen.answerStream("q", CONTEXT, NATIVE_SYSTEM_PROMPT)),
    ).toBe(`Step 1${CONTENT_FILTER_NOTICE}`);
    expect(o.onContentFiltered).toHaveBeenCalledOnce();
  });

  it("treats model_context_window_exceeded as truncation", async () => {
    const o = opts();
    const gen = new ClaudeGenerator(o);
    client(gen).messages.create = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Step 1" }],
      stop_reason: "model_context_window_exceeded",
    });
    const r = await gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(r.answer).toBe(`Step 1${TRUNCATION_NOTICE}`);
    expect(o.onTruncated).toHaveBeenCalledOnce();
    expect(o.onContentFiltered).not.toHaveBeenCalled();
  });
});
