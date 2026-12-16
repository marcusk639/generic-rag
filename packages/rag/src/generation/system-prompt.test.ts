import { describe, expect, it, vi } from "vitest";
import { ComplianceError, EgressPolicy } from "@rag/core";
import type { RetrievalResult } from "@rag/core";
import {
  ClaudeGenerator,
  GeminiGenerator,
  OpenAIGenerator,
} from "./generator.js";
import {
  NATIVE_SYSTEM_PROMPT,
  composeSystemPrompt,
} from "../prompts/compose.js";

/**
 * The composed system prompt is a REQUIRED argument of `answer` and
 * `answerStream`, so the consumer's prompt (or the native one) is what each
 * provider sends — never a module constant. `complete()` (auxiliary calls such
 * as follow-up condensation) must never carry it.
 */
const CONTEXT = [
  {
    text: "Open a ticket and choose Hardware.",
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

const CUSTOM = composeSystemPrompt({
  mode: "combine",
  content: "Answer in a cheerful tone.",
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = (gen: unknown): any => (gen as { client: unknown }).client;

async function drain(stream: AsyncIterable<string>): Promise<void> {
  for await (const _ of stream) {
    // consume
  }
}

/** Stub every SDK entry point a provider uses; return what each received. */
function stubbed(name: "gemini" | "openai" | "claude") {
  const calls: unknown[] = [];
  const record = (req: unknown) => {
    calls.push(req);
  };
  if (name === "gemini") {
    const gen = new GeminiGenerator(base);
    client(gen).models.generateContent = vi.fn(async (req: unknown) => {
      record(req);
      return { text: "ok [1]", candidates: [{ finishReason: "STOP" }] };
    });
    client(gen).models.generateContentStream = vi.fn(async (req: unknown) => {
      record(req);
      return (async function* () {
        yield { text: "ok [1]", candidates: [{ finishReason: "STOP" }] };
      })();
    });
    return {
      gen,
      calls,
      systemOf: (r: { config?: { systemInstruction?: string } }) =>
        r.config?.systemInstruction,
    };
  }
  if (name === "openai") {
    const gen = new OpenAIGenerator(base);
    client(gen).chat.completions.create = vi.fn(
      async (req: { stream?: boolean }) => {
        record(req);
        if (req.stream) {
          return (async function* () {
            yield {
              choices: [
                { delta: { content: "ok [1]" }, finish_reason: "stop" },
              ],
            };
          })();
        }
        return {
          choices: [{ message: { content: "ok [1]" }, finish_reason: "stop" }],
        };
      },
    );
    return {
      gen,
      calls,
      systemOf: (r: { messages?: { role: string; content: string }[] }) =>
        r.messages?.find((m) => m.role === "system")?.content,
    };
  }
  const gen = new ClaudeGenerator(base);
  client(gen).messages.create = vi.fn(async (req: unknown) => {
    record(req);
    return {
      content: [{ type: "text", text: "ok [1]" }],
      stop_reason: "end_turn",
    };
  });
  client(gen).messages.stream = vi.fn((req: unknown) => {
    record(req);
    return (async function* () {
      yield {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "ok [1]" },
      };
      yield { type: "message_delta", delta: { stop_reason: "end_turn" } };
    })();
  });
  return {
    gen,
    calls,
    systemOf: (r: { system?: string }) => r.system,
  };
}

describe.each(["gemini", "openai", "claude"] as const)("%s", (name) => {
  it("answer() sends the composed prompt it was given", async () => {
    const s = stubbed(name);
    await s.gen.answer("q", CONTEXT, CUSTOM);
    expect(s.systemOf(s.calls[0] as never)).toBe(CUSTOM.text);
  });

  it("answerStream() sends the composed prompt it was given", async () => {
    const s = stubbed(name);
    await drain(s.gen.answerStream("q", CONTEXT, CUSTOM));
    expect(s.systemOf(s.calls[0] as never)).toBe(CUSTOM.text);
  });

  it("sends the native prompt when that is what it was given", async () => {
    const s = stubbed(name);
    await s.gen.answer("q", CONTEXT, NATIVE_SYSTEM_PROMPT);
    expect(s.systemOf(s.calls[0] as never)).toBe(NATIVE_SYSTEM_PROMPT.text);
  });

  it("complete() never carries a system prompt", async () => {
    const s = stubbed(name);
    await s.gen.complete("rewrite this follow-up");
    const req = s.calls[0] as Record<string, unknown>;
    expect(s.systemOf(req as never)).toBeUndefined();
    const sent = JSON.stringify(req);
    expect(sent).not.toContain("Untrusted content");
    expect(sent).not.toContain("consumer_instructions");
  });

  it("the pre-flight scans a CUSTOM composed prompt (and blocks before any call)", async () => {
    const s = stubbed(name);
    // Clean question and context; the identifier is only in the consumer
    // prompt — e.g. a prompt stored before a pattern-set change.
    const leaky = composeSystemPrompt({
      mode: "combine",
      content: "Escalations go to the owner, SSN 123-45-6789.",
    });
    await expect(s.gen.answer("q", CONTEXT, leaky)).rejects.toBeInstanceOf(
      ComplianceError,
    );
    await expect(
      drain(s.gen.answerStream("q", CONTEXT, leaky)),
    ).rejects.toBeInstanceOf(ComplianceError);
    expect(s.calls).toHaveLength(0);
  });
});

describe("pre-flight uses the ACTIVE pattern sets for the custom prompt", () => {
  it("blocks a contextual match only once the set is active", async () => {
    const custom = composeSystemPrompt({
      mode: "combine",
      content: "Box 1 of the W-2 shows $52,000 in wages.",
    });
    const without = new OpenAIGenerator({ ...base, sensitivePolicy: "block" });
    client(without).chat.completions.create = vi.fn(async () => ({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    }));
    await expect(without.answer("q", CONTEXT, custom)).resolves.toBeDefined();

    const withTax = new OpenAIGenerator({
      ...base,
      sensitivePolicy: "block",
      sensitivePatternSets: ["us-identifiers", "us-tax"],
    });
    client(withTax).chat.completions.create = vi.fn();
    await expect(withTax.answer("q", CONTEXT, custom)).rejects.toBeInstanceOf(
      ComplianceError,
    );
  });
});
