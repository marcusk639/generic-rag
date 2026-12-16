import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_SYSTEM_PROMPT } from "../prompts/compose.js";
import type {
  ContentScreen,
  ContentScreenHit,
  RetrievalResult,
} from "@rag/core";
import { ComplianceError, EgressPolicy } from "@rag/core";
import { screenGenerationContext } from "./screen-context.js";
import {
  ClaudeGenerator,
  GeminiGenerator,
  OpenAIGenerator,
} from "./generator.js";

/** Synthetic client name used as the screen's trigger. */
const NAME = "Avery Quillfeather";
const NAME_HIT: ContentScreenHit = {
  category: "protected-term",
  locator: "chars:0-18",
};

/** Hits whenever the text contains NAME. */
const nameScreen: ContentScreen = {
  namesEnabled: true,
  screen: async (text) => (text.includes(NAME) ? [NAME_HIT] : []),
};

function chunk(id: string, text: string): RetrievalResult {
  return {
    text,
    score: 1,
    denseScore: 1,
    sparseScore: 0,
    document: { id: `doc-${id}`, title: "SOP", sourceId: "s", metadata: {} },
    chunk: { id, ordinal: 0, headingPath: [] },
  } as unknown as RetrievalResult;
}

const CLEAN = chunk(
  "clean",
  "File the engagement letter in the client folder.",
);
const NAMED = chunk("named", `Example: the ${NAME} engagement letter.`);

describe("screenGenerationContext with a content screen", () => {
  it("refuses a question that names a client, whatever the sensitive-data policy", async () => {
    for (const policy of ["block", "warn"] as const) {
      await expect(
        screenGenerationContext(
          `what did we do for ${NAME}?`,
          [CLEAN],
          policy,
          undefined,
          undefined,
          nameScreen,
        ),
      ).rejects.toThrow(/content screen: protected-term/);
    }
  });

  it("never puts the matched name in the error", async () => {
    try {
      await screenGenerationContext(
        `what did we do for ${NAME}?`,
        [CLEAN],
        "warn",
        undefined,
        undefined,
        nameScreen,
      );
    } catch (e) {
      expect(e).toBeInstanceOf(ComplianceError);
      expect(String(e)).not.toContain(NAME);
    }
  });

  it("drops a passage naming a client and keeps the rest", async () => {
    const r = await screenGenerationContext(
      "how do we file?",
      [NAMED, CLEAN],
      "warn",
      undefined,
      undefined,
      nameScreen,
    );
    expect(r.context).toEqual([CLEAN]);
    expect(r.dropped).toEqual([
      {
        chunkId: "named",
        documentId: "doc-named",
        patterns: ["client-screen:protected-term"],
      },
    ]);
  });

  it("refuses when every passage names a client", async () => {
    await expect(
      screenGenerationContext(
        "how do we file?",
        [NAMED],
        "warn",
        undefined,
        undefined,
        nameScreen,
      ),
    ).rejects.toThrow(ComplianceError);
  });

  it("still applies under policy off, which relaxes only the contextual patterns", async () => {
    await expect(
      screenGenerationContext(
        `about ${NAME}`,
        [CLEAN],
        "off",
        undefined,
        undefined,
        nameScreen,
      ),
    ).rejects.toThrow(/content screen: protected-term/);
    const r = await screenGenerationContext(
      "how do we file?",
      [NAMED, CLEAN],
      "off",
      undefined,
      undefined,
      nameScreen,
    );
    expect(r.context).toEqual([CLEAN]);
    expect(r.dropped.map((d) => d.chunkId)).toEqual(["named"]);
  });

  it("changes nothing when no content screen is configured", async () => {
    const r = await screenGenerationContext(
      "how do we file?",
      [NAMED, CLEAN],
      "warn",
    );
    expect(r.context).toEqual([NAMED, CLEAN]);
  });
});

describe("generator pre-flight with a content screen", () => {
  const TRANSPORT_REACHED = "stubbed-transport-reached";
  const stubFetch = (() =>
    Promise.reject(new Error(TRANSPORT_REACHED))) as unknown as typeof fetch;
  beforeEach(() => vi.stubGlobal("fetch", stubFetch));
  afterEach(() => vi.unstubAllGlobals());

  const opts = (contentScreen: ContentScreen, onContextDropped = vi.fn()) => ({
    apiKey: "test-key",
    model: "test-model",
    egressPolicy: new EgressPolicy([
      "generativelanguage.googleapis.com",
      "api.openai.com",
      "api.anthropic.com",
    ]),
    sensitivePolicy: "warn" as const,
    fetch: stubFetch,
    contentScreen,
    onContextDropped,
  });

  async function outcome(
    gen: {
      answer: (
        q: string,
        c: RetrievalResult[],
        p: typeof NATIVE_SYSTEM_PROMPT,
      ) => Promise<unknown>;
    },
    context: RetrievalResult[],
  ): Promise<"blocked" | "passed"> {
    try {
      await gen.answer("how do we file?", context, NATIVE_SYSTEM_PROMPT);
      return "passed";
    } catch (err) {
      if (err instanceof ComplianceError) return "blocked";
      const msg = err instanceof Error ? err.message : "";
      const cause = (err as { cause?: unknown })?.cause;
      if (msg.includes(TRANSPORT_REACHED)) return "passed";
      if (cause instanceof Error && cause.message.includes(TRANSPORT_REACHED))
        return "passed";
      throw err;
    }
  }

  for (const [name, make] of [
    ["gemini", (o: never) => new GeminiGenerator(o)],
    ["openai", (o: never) => new OpenAIGenerator(o)],
    ["claude", (o: never) => new ClaudeGenerator(o)],
  ] as const) {
    describe(name, () => {
      it("screen() drops a named passage, and answer() proceeds on the rest (the services flow)", async () => {
        const dropped = vi.fn();
        const gen = make(opts(nameScreen, dropped) as never) as unknown as {
          screen: (
            q: string,
            c: RetrievalResult[],
          ) => Promise<RetrievalResult[]>;
          answer: (
            q: string,
            c: RetrievalResult[],
            p: typeof NATIVE_SYSTEM_PROMPT,
          ) => Promise<unknown>;
        };
        const kept = await gen.screen("how do we file?", [NAMED, CLEAN]);
        expect(kept).toEqual([CLEAN]);
        expect(dropped).toHaveBeenCalledOnce();
        expect(await outcome(gen, kept)).toBe("passed");
      });

      it("the whole-prompt pre-flight runs the screen on the assembled prompt", async () => {
        // A caller that skips screen() and hands answer() a named passage is
        // still stopped: the pre-flight screens the prompt itself.
        const gen = make(opts(nameScreen) as never);
        expect(await outcome(gen, [NAMED])).toBe("blocked");
        expect(await outcome(gen, [CLEAN])).toBe("passed");
      });
    });
  }
});
