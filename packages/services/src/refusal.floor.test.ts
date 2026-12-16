import { describe, expect, it } from "vitest";
import { composeSystemPrompt } from "@rag/rag";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  EMPTY_ANSWER,
  REFUSAL_LITERALS,
  RELATED_MATERIAL_PREFIX,
  isRefusal,
} from "./refusal.js";

/**
 * `isRefusal` recognises a case-C answer by exact literals. Those literals
 * must be what the model is TOLD to write, in every composition — including
 * replace mode, where a consumer prompt removes everything except the floor.
 */
const require = createRequire(import.meta.url);
const ragDist = dirname(require.resolve("@rag/rag"));
const FLOOR = readFileSync(
  join(ragDist, "prompts", "generation-safety-floor.md"),
  "utf8",
);

describe("refusal literals vs the safety floor", () => {
  it.each(REFUSAL_LITERALS)("the floor contains %j verbatim", (literal) => {
    expect(FLOOR).toContain(literal);
  });

  it("replace mode still carries every literal", () => {
    const replaced = composeSystemPrompt({
      mode: "replace",
      content: "You are the facilities desk assistant.",
    }).text;
    for (const literal of REFUSAL_LITERALS) {
      expect(replaced).toContain(literal);
    }
  });

  it("a refusal written exactly as the replace-mode prompt prescribes satisfies isRefusal", () => {
    const replaced = composeSystemPrompt({
      mode: "replace",
      content: "Be brief.",
    }).text;
    // Take the sentence and the related-material line shape from the prompt
    // itself rather than from refusal.ts, so the two are checked against
    // each other.
    const sentence = replaced.match(/Say exactly: "([^"]+)"/)?.[1];
    expect(sentence).toBe(EMPTY_ANSWER);
    const relatedShape = replaced.match(
      new RegExp(`"(${RELATED_MATERIAL_PREFIX} <title> \\[N\\])"`),
    )?.[1];
    expect(relatedShape).toBeDefined();
    const fixture = `${sentence}\n${relatedShape!
      .replace("<title>", "Travel SOP")
      .replace("[N]", "[2]")}`;
    expect(isRefusal(fixture)).toBe(true);
  });
});
