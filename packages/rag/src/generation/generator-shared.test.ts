import { describe, expect, it, vi } from "vitest";
import type { RetrievalResult } from "@rag/core";
import { composeSystemPrompt } from "../prompts/compose.js";
import { answerPrompt } from "./generator-shared.js";

const CONTEXT = [
  {
    text: "Revenue was 12.",
    score: 1,
    denseScore: 1,
    sparseScore: 0,
    document: { id: "d", title: "Report", sourceId: "src-1", metadata: {} },
    chunk: { id: "c", ordinal: 0, headingPath: [] },
  },
] as unknown as RetrievalResult[];

describe("answerPrompt — source tags follow the knowledge-base blocks", () => {
  it("tags documents with source= when the system prompt has a knowledge-base block", async () => {
    const preFlight = vi.fn().mockResolvedValue(undefined);
    const system = composeSystemPrompt(null, [
      { sourceId: "src-1", content: "Figures are in thousands." },
    ]);
    const prompt = await answerPrompt("q", CONTEXT, system, preFlight);
    expect(prompt).toContain('<document index="1" source="src-1"');
    // The pre-flight scans the composed system prompt with the tagged prompt.
    expect(preFlight).toHaveBeenCalledWith(`${system.text}\n\n${prompt}`);
  });

  it("leaves documents untagged for a consumer-only or native prompt", async () => {
    const preFlight = vi.fn().mockResolvedValue(undefined);
    for (const system of [
      composeSystemPrompt(),
      composeSystemPrompt({ mode: "combine", content: "Be brief." }),
    ]) {
      expect(await answerPrompt("q", CONTEXT, system, preFlight)).not.toContain(
        "source=",
      );
    }
  });
});
