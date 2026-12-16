import { describe, expect, it, vi } from "vitest";
import type { ComposedSystemPrompt, RetrievalResult } from "@rag/core";
import { ComplianceError, EgressError, EgressPolicy } from "@rag/core";
import {
  buildPrompt,
  ClaudeGenerator,
  GeminiGenerator,
  type GeneratorOptions,
  OpenAIGenerator,
} from "./generator.js";
import { composeSystemPrompt } from "../prompts/compose.js";

/**
 * The COMPLETE request each provider sends from `answer()`, `answerStream()`
 * and `complete()`, pinned with `toStrictEqual` on every argument of the SDK
 * call, plus the pre-flight refusing before any client call on all three.
 * Any change to what reaches the SDK fails these tests.
 *
 * Stubs follow `truncation.test.ts`. Every stream stub reports a finish
 * reason, since `answerStream` throws GENERATION_INCOMPLETE without one.
 */

const QUESTION = "how do I open a new client";
const BARE_PROMPT = "rewrite this follow-up";
const CONTEXT = [
  {
    text: "# Intake SOP › Step 1\nOpen the client record.",
    score: 1,
    denseScore: 0.9,
    sparseScore: 0,
    document: { id: "d", title: "Intake SOP", sourceId: "s", metadata: {} },
    chunk: { id: "c", ordinal: 0, headingPath: ["Step 1"] },
  },
] as unknown as RetrievalResult[];
const PROMPT = buildPrompt(QUESTION, CONTEXT);
const SYSTEM: ComposedSystemPrompt = composeSystemPrompt({
  mode: "combine",
  content: "Answer cheerfully.",
});

const HOSTS = [
  "generativelanguage.googleapis.com",
  "api.openai.com",
  "api.anthropic.com",
];
const base: GeneratorOptions = {
  apiKey: "k",
  model: "m",
  egressPolicy: new EgressPolicy(HOSTS),
  sensitivePolicy: "warn",
};
const tuned: GeneratorOptions = {
  ...base,
  maxOutputTokens: 1234,
  thinkingBudget: 256,
};

/** Reach the SDK client a generator wraps, to stub its network call. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = (gen: unknown): any => (gen as { client: unknown }).client;

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const t of stream) out += t;
  return out;
}

const userAndSystem = [
  { role: "system", content: SYSTEM.text },
  { role: "user", content: PROMPT },
];

function gemini(opts: GeneratorOptions) {
  const gen = new GeminiGenerator(opts);
  const generateContent = vi.fn().mockResolvedValue({
    text: "ok",
    candidates: [{ finishReason: "STOP" }],
  });
  const generateContentStream = vi.fn().mockResolvedValue(
    (async function* () {
      yield { text: "ok", candidates: [{ finishReason: "STOP" }] };
    })(),
  );
  client(gen).models.generateContent = generateContent;
  client(gen).models.generateContentStream = generateContentStream;
  return { gen, spies: [generateContent, generateContentStream] };
}

function openai(opts: GeneratorOptions) {
  const gen = new OpenAIGenerator(opts);
  const create = vi.fn(async (params: { stream?: boolean }) =>
    params.stream
      ? (async function* () {
          yield {
            choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          };
        })()
      : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
  );
  client(gen).chat.completions.create = create;
  return { gen, spies: [create] };
}

function claude(opts: GeneratorOptions) {
  const gen = new ClaudeGenerator(opts);
  const create = vi.fn().mockResolvedValue({
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
  });
  const stream = vi.fn().mockReturnValue(
    (async function* () {
      yield {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "ok" },
      };
      yield { type: "message_delta", delta: { stop_reason: "end_turn" } };
      yield { type: "message_stop" };
    })(),
  );
  client(gen).messages.create = create;
  client(gen).messages.stream = stream;
  return { gen, spies: [create, stream] };
}

describe("Gemini request params", () => {
  const config = (maxOutputTokens: number | undefined) => ({
    systemInstruction: SYSTEM.text,
    temperature: 0.2,
    maxOutputTokens,
  });

  it.each([
    ["defaults", base, config(undefined)],
    [
      "maxOutputTokens + thinkingBudget",
      tuned,
      { ...config(1234), thinkingConfig: { thinkingBudget: 256 } },
    ],
  ])("answer() and answerStream() with %s", async (_label, opts, cfg) => {
    const { gen, spies } = gemini(opts);
    const [generateContent, generateContentStream] = spies;
    expect((await gen.answer(QUESTION, CONTEXT, SYSTEM)).answer).toBe("ok");
    expect(await collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM))).toBe(
      "ok",
    );
    expect(generateContent!.mock.calls).toStrictEqual([
      [{ model: "m", contents: PROMPT, config: cfg }],
    ]);
    expect(generateContentStream!.mock.calls).toStrictEqual([
      [
        {
          model: "m",
          contents: PROMPT,
          config: { ...cfg, abortSignal: expect.any(AbortSignal) },
        },
      ],
    ]);
  });

  it.each([base, tuned])("complete() (case %#)", async (opts) => {
    const { gen, spies } = gemini(opts);
    expect(await gen.complete(BARE_PROMPT)).toBe("ok");
    expect(spies[0]!.mock.calls).toStrictEqual([
      [{ model: "m", contents: BARE_PROMPT, config: { temperature: 0 } }],
    ]);
  });
});

describe("OpenAI request params", () => {
  it.each([
    ["defaults", base, undefined],
    ["maxOutputTokens", tuned, 1234],
  ])("answer() and answerStream() with %s", async (_label, opts, maxTokens) => {
    const { gen, spies } = openai(opts);
    expect((await gen.answer(QUESTION, CONTEXT, SYSTEM)).answer).toBe("ok");
    expect(await collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM))).toBe(
      "ok",
    );
    expect(spies[0]!.mock.calls).toStrictEqual([
      [
        {
          model: "m",
          temperature: 0.2,
          max_tokens: maxTokens,
          messages: userAndSystem,
        },
      ],
      [
        {
          model: "m",
          temperature: 0.2,
          max_tokens: maxTokens,
          stream: true,
          messages: userAndSystem,
        },
      ],
    ]);
  });

  it.each([base, tuned])("complete() (case %#)", async (opts) => {
    const { gen, spies } = openai(opts);
    expect(await gen.complete(BARE_PROMPT)).toBe("ok");
    expect(spies[0]!.mock.calls).toStrictEqual([
      [
        {
          model: "m",
          temperature: 0,
          messages: [{ role: "user", content: BARE_PROMPT }],
        },
      ],
    ]);
  });
});

describe("Claude request params", () => {
  // No `temperature`, deliberately: see `request()` in generator.ts.
  it.each([
    ["defaults", base, 16_000],
    ["maxOutputTokens", tuned, 1234],
  ])("answer() and answerStream() with %s", async (_label, opts, maxTokens) => {
    const { gen, spies } = claude(opts);
    const [create, stream] = spies;
    expect((await gen.answer(QUESTION, CONTEXT, SYSTEM)).answer).toBe("ok");
    expect(await collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM))).toBe(
      "ok",
    );
    const params = {
      model: "m",
      max_tokens: maxTokens,
      system: SYSTEM.text,
      messages: [{ role: "user", content: PROMPT }],
    };
    expect(create!.mock.calls).toStrictEqual([[params]]);
    expect(stream!.mock.calls).toStrictEqual([[params]]);
  });

  it.each([base, tuned])("complete() (case %#)", async (opts) => {
    const { gen, spies } = claude(opts);
    expect(await gen.complete(BARE_PROMPT)).toBe("ok");
    expect(spies[0]!.mock.calls).toStrictEqual([
      [
        {
          model: "m",
          max_tokens: 4_096,
          messages: [{ role: "user", content: BARE_PROMPT }],
        },
      ],
    ]);
  });
});

const PROVIDERS = [
  ["gemini", gemini],
  ["openai", openai],
  ["claude", claude],
] as const;

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe.each(PROVIDERS)("%s pre-flight", (_name, make) => {
  // An SSN is identifying: it blocks even under sensitivePolicy=warn.
  const SSN = "SSN 123-45-6789";
  const custom = composeSystemPrompt({
    mode: "combine",
    content: `Always cite ${SSN}.`,
  });
  const blocked = [
    [
      "the question",
      { ...base },
      QUESTION + ` ${SSN}`,
      SYSTEM,
      ComplianceError,
    ],
    ["a custom system prompt", { ...base }, QUESTION, custom, ComplianceError],
    [
      "a host off the allow-list",
      { ...base, egressPolicy: new EgressPolicy([]) },
      QUESTION,
      SYSTEM,
      EgressError,
    ],
  ] as const;

  it.each(blocked)(
    "answer() and answerStream() refuse %s before any client call",
    async (_label, opts, question, system, ErrorClass) => {
      const { gen, spies } = make(opts);
      expect(
        await rejection(() => gen.answer(question, CONTEXT, system)),
      ).toBeInstanceOf(ErrorClass);
      expect(
        await rejection(() =>
          collect(gen.answerStream(question, CONTEXT, system)),
        ),
      ).toBeInstanceOf(ErrorClass);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    },
  );

  // A pre-flight passing another provider's host, or a literal default host
  // instead of the configured one, would let the allow-list vouch for a host
  // the client never contacts.
  const methods = (gen: ReturnType<typeof make>["gen"]) => [
    () => gen.answer(QUESTION, CONTEXT, SYSTEM),
    () => collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM)),
    () => gen.complete(BARE_PROMPT),
  ];

  it("checks its own host on every method", async () => {
    const own = { gemini: HOSTS[0], openai: HOSTS[1], claude: HOSTS[2] }[_name];
    const { gen, spies } = make({
      ...base,
      egressPolicy: new EgressPolicy(HOSTS.filter((h) => h !== own)),
    });
    for (const call of methods(gen)) {
      expect(await rejection(call)).toBeInstanceOf(EgressError);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  // Gemini refuses `baseURL` at construction (see GEMINI_BASE_URL_REFUSAL).
  it.skipIf(_name === "gemini")(
    "checks a configured baseURL, not its default host, on every method",
    async () => {
      const { gen, spies } = make({
        ...base,
        baseURL: "https://llm.internal.example/v1",
      });
      for (const call of methods(gen)) {
        expect(await rejection(call)).toBeInstanceOf(EgressError);
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "an identifier in the prompt",
      base,
      `${BARE_PROMPT} ${SSN}`,
      ComplianceError,
    ],
    [
      "a host off the allow-list",
      { ...base, egressPolicy: new EgressPolicy([]) },
      BARE_PROMPT,
      EgressError,
    ],
  ] as const)(
    "complete() refuses %s before any client call",
    async (_label, opts, prompt, ErrorClass) => {
      const { gen, spies } = make(opts);
      expect(await rejection(() => gen.complete(prompt))).toBeInstanceOf(
        ErrorClass,
      );
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    },
  );
});
