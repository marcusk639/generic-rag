import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  ComplianceError,
  scanForSensitiveData,
  type EmbeddingProvider,
  type RetrievalResult,
} from "@rag/core";
import { screenGenerationContext, withQuerySensitiveScreen } from "@rag/rag";
import { askQuestion, askQuestionStream } from "./ask.js";
import {
  ADMIN_CALLER,
  retrievalResult,
  DEFAULT_TOP_K,
} from "./ask.test-harness.js";
import type { ServiceDeps } from "./deps.js";

const SSN = "123-45-6789";

/**
 * Real-logic fakes: the generator's `screen` is the real per-chunk screen under
 * `block`, and `complete`/`answer`/`answerStream` run the real sensitive-data pre-flight
 * (`scanForSensitiveData` -> `ComplianceError`) BEFORE recording. `modelSaw()` therefore
 * holds only what would actually have reached a generation model.
 */
function setup(opts: { rewrite?: string } = {}) {
  const seen: string[] = [];
  const embedded: string[] = [];

  const preFlight = (prompt: string) => {
    if (scanForSensitiveData(prompt).detected) {
      throw new ComplianceError("Sensitive data detected in the prompt");
    }
    seen.push(prompt);
  };
  const contextText = (ctx: RetrievalResult[]) =>
    ctx.map((r) => r.text).join("\n");

  const generator = {
    screen: async (q: string, ctx: RetrievalResult[]) =>
      (await screenGenerationContext(q, ctx, "block")).context,
    complete: async (prompt: string) => {
      preFlight(prompt);
      return opts.rewrite ?? "rewritten standalone question";
    },
    answer: async (q: string, ctx: RetrievalResult[]) => {
      preFlight(`${q}\n${contextText(ctx)}`);
      return { answer: "grounded [1]", citations: [] };
    },
    async *answerStream(q: string, ctx: RetrievalResult[]) {
      preFlight(`${q}\n${contextText(ctx)}`);
      yield "grounded [1]";
    },
  };

  const innerEmbedder: EmbeddingProvider = {
    name: "fake",
    model: "fake",
    dimensions: 3,
    embed: async (t) => {
      embedded.push(t);
      return [0, 0, 0];
    },
    embedBatch: async (ts) => {
      embedded.push(...ts);
      return ts.map(() => [0, 0, 0]);
    },
    embedQuery: async (t) => {
      embedded.push(t);
      return [0, 0, 0];
    },
  };
  const embedder = withQuerySensitiveScreen(innerEmbedder);

  const deps = {
    db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
    queue: {},
    retriever: {
      search: async (query: { query: string }) => {
        await embedder.embedQuery!(query.query);
        return [retrievalResult("1")];
      },
    },
    generator,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  } as unknown as ServiceDeps;

  return { deps, modelSaw: () => [...seen], embedded: () => [...embedded] };
}

const ask = (deps: ServiceDeps, input: Parameters<typeof askQuestion>[1]) =>
  askQuestion(deps, input, DEFAULT_TOP_K, ADMIN_SCOPE, null, ADMIN_CALLER);

async function drain(
  deps: ServiceDeps,
  input: Parameters<typeof askQuestion>[1],
) {
  const events = [];
  for await (const e of askQuestionStream(
    deps,
    input,
    DEFAULT_TOP_K,
    ADMIN_SCOPE,
    null,
    ADMIN_CALLER,
  )) {
    events.push(e);
  }
  return events;
}

const cases: Array<
  [
    string,
    (d: ServiceDeps, i: Parameters<typeof askQuestion>[1]) => Promise<unknown>,
  ]
> = [
  ["askQuestion", ask],
  ["askQuestionStream", drain],
];

describe.each(cases)(
  "Sensitive data never reaches a model (%s)",
  (_name, run) => {
    it("question with sensitive data is refused before any model or embedder call", async () => {
      const { deps, modelSaw, embedded } = setup();
      await expect(
        run(deps, { question: "refund for " + SSN }),
      ).rejects.toBeInstanceOf(ComplianceError);
      expect(modelSaw()).toEqual([]);
      expect(embedded()).toEqual([]);
    });

    it("sensitive data only in history never reaches the model", async () => {
      const { deps, modelSaw, embedded } = setup();
      await run(deps, {
        question: "and the deadline?",
        history: [{ role: "user", content: "my SSN is " + SSN }],
      });
      // The rewrite prompt carried the history, so its pre-flight refused it and
      // the request fell back to the original (clean) question.
      expect(embedded()).toEqual(["and the deadline?"]);
      expect(modelSaw().some((s) => s.includes(SSN))).toBe(false);
      expect(modelSaw().some((s) => s.includes("and the deadline?"))).toBe(
        true,
      );
    });

    it("a rewrite that carries sensitive data forward is not embedded or answered", async () => {
      const { deps, modelSaw, embedded } = setup({
        rewrite: "deadline for " + SSN,
      });
      await run(deps, {
        question: "and the deadline?",
        history: [{ role: "user", content: "tell me about extensions" }],
      });
      // The rewrite was screened again and discarded: only the clean original
      // question was ever embedded.
      expect(embedded()).toEqual(["and the deadline?"]);
      expect(embedded().some((s) => s.includes(SSN))).toBe(false);
      expect(modelSaw().some((s) => s.includes(SSN))).toBe(false);
    });
  },
);
