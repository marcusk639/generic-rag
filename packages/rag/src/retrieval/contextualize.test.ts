import { describe, expect, it, vi } from "vitest";
import {
  buildContextualizePrompt,
  contextualizeQuestion,
  type ConversationTurn,
} from "./contextualize.js";

const HISTORY: ConversationTurn[] = [
  { role: "user", content: "How do I request a laptop for a new hire?" },
  {
    role: "assistant",
    content: "Open a service-desk ticket and select HW-STD-LAPTOP [1].",
  },
];

describe("contextualizeQuestion", () => {
  it("returns the question unchanged and never calls the model when there is no history", async () => {
    const complete = vi.fn();
    expect(await contextualizeQuestion(complete, "What is the SOP?", [])).toBe(
      "What is the SOP?",
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it("returns the trimmed rewrite when there is history", async () => {
    const complete = vi
      .fn()
      .mockResolvedValue("  How do I set up a new payroll client?\n");
    expect(
      await contextualizeQuestion(
        complete,
        "and for payroll clients?",
        HISTORY,
      ),
    ).toBe("How do I set up a new payroll client?");
  });

  it("fails open to the original question when the model throws", async () => {
    const complete = vi.fn().mockRejectedValue(new Error("down"));
    expect(
      await contextualizeQuestion(complete, "and a monitor?", HISTORY),
    ).toBe("and a monitor?");
  });

  it("falls back to the original question on empty model output", async () => {
    const complete = vi.fn().mockResolvedValue("   ");
    expect(
      await contextualizeQuestion(complete, "and a monitor?", HISTORY),
    ).toBe("and a monitor?");
  });

  it("falls back when the model rambles instead of returning one question", async () => {
    const complete = vi.fn().mockResolvedValue("x".repeat(2_000));
    expect(
      await contextualizeQuestion(complete, "and a monitor?", HISTORY),
    ).toBe("and a monitor?");
  });

  it("feeds only the last maxTurns turns, each capped at maxCharsPerTurn", async () => {
    const complete = vi.fn().mockResolvedValue("rewritten");
    const long: ConversationTurn[] = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn-${i} ${"y".repeat(50)}`,
    }));
    await contextualizeQuestion(complete, "q", long, {
      maxTurns: 2,
      maxCharsPerTurn: 10,
    });
    const prompt = complete.mock.calls[0]?.[0] as string;
    expect(prompt).not.toContain("turn-7");
    expect(prompt).toContain("turn-8");
    expect(prompt).toContain("turn-9");
    expect(prompt).not.toContain("y".repeat(11));
  });
});

describe("buildContextualizePrompt", () => {
  it("marks the conversation as data and asks for the question only", () => {
    const prompt = buildContextualizePrompt("and a monitor?", HISTORY);
    expect(prompt).toContain("and a monitor?");
    expect(prompt).toContain("HW-STD-LAPTOP");
    expect(prompt).toMatch(/only the rewritten question/i);
  });
});

describe("contextualizeQuestion onError", () => {
  it("reports the error it fails open on", async () => {
    const err = new Error("blocked");
    const onError = vi.fn();
    const complete = vi.fn().mockRejectedValue(err);
    await contextualizeQuestion(
      complete,
      "q",
      [{ role: "user", content: "h" }],
      { onError },
    );
    expect(onError).toHaveBeenCalledWith(err);
  });

  it("reports an empty rewrite instead of falling back silently", async () => {
    // A thinking model that spends its whole budget returns "" — that must be
    // as visible in the logs as a thrown error.
    const onError = vi.fn();
    const result = await contextualizeQuestion(
      vi.fn().mockResolvedValue("   "),
      "q",
      [{ role: "user", content: "h" }],
      { onError },
    );
    expect(result).toBe("q");
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe("contextualizeQuestion output cleanup", () => {
  const history: ConversationTurn[] = [{ role: "user", content: "h" }];
  const rewrite = (raw: string) =>
    contextualizeQuestion(vi.fn().mockResolvedValue(raw), "q", history);

  // The prompt's few-shot examples label their output "Rewritten:"; small
  // models echo the label or wrap the question in quotes, and either one
  // would be embedded and keyword-searched as part of the query.
  it.each([
    ["Rewritten: What is the VPN policy?", "What is the VPN policy?"],
    ["rewritten question: What is the VPN policy?", "What is the VPN policy?"],
    ['"What is the VPN policy?"', "What is the VPN policy?"],
    ["“What is the VPN policy?”", "What is the VPN policy?"],
    ['Rewritten: "What is the VPN policy?"', "What is the VPN policy?"],
  ])("strips a label or wrapping quotes from %j", async (raw, expected) => {
    expect(await rewrite(raw)).toBe(expected);
  });

  it("keeps quotes that are part of the question", async () => {
    const q = 'Where is the "Q3 Forecast" workbook stored?';
    expect(await rewrite(q)).toBe(q);
  });

  it("falls back to the original question when only a label comes back", async () => {
    expect(await rewrite("Rewritten:")).toBe("q");
  });
});
