import { describe, expect, it } from "vitest";
import { answerCard, emptyScopeCard, errorCard, usageCard } from "./cards.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Attachment structure not fully typed; deps are injected
function text(att: any): string {
  return JSON.stringify(att.content);
}

describe("cards", () => {
  it("answer card always includes the server disclaimer verbatim", () => {
    const att = answerCard({
      answer: "A",
      citations: [],
      disclaimer: "AI-generated draft — verify.",
    });
    expect(text(att)).toContain("AI-generated draft — verify.");
    expect(text(att)).toContain("A");
  });
  it("answer card renders each citation title with its index", () => {
    const att = answerCard({
      answer: "A",
      citations: [
        {
          index: 1,
          title: "Intake SOP",
          documentId: "d1",
          downloadable: false,
        },
      ],
      disclaimer: "d",
    });
    expect(text(att)).toContain("Intake SOP");
    expect(text(att)).toContain("1");
  });
  it("citation with a valid http(s) url gets an OpenUrl action targeting that exact url", () => {
    const att = answerCard({
      answer: "A",
      citations: [
        {
          index: 1,
          title: "Intake SOP",
          documentId: "d1",
          downloadable: true,
          url: "https://contoso.sharepoint.com/sites/kb/Intake-SOP.docx",
        },
      ],
      disclaimer: "d",
    });
    const content = text(att);
    expect(content).toContain("Action.OpenUrl");
    expect(content).toContain(
      "https://contoso.sharepoint.com/sites/kb/Intake-SOP.docx",
    );
  });
  it("citation without a url (or a non-http value) renders text only, no OpenUrl, no dead placeholder link", () => {
    const att = answerCard({
      answer: "A",
      citations: [
        {
          index: 1,
          title: "Intake SOP",
          documentId: "d1",
          downloadable: true,
        },
        {
          index: 2,
          title: "Legacy Memo",
          documentId: "d2",
          downloadable: false,
          url: "javascript:alert(1)",
        },
      ],
      disclaimer: "d",
    });
    const content = text(att);
    expect(content).toContain("Intake SOP");
    expect(content).toContain("Legacy Memo");
    expect(content).not.toContain("Action.OpenUrl");
    // Split the literal so this negative assertion isn't itself flagged by a
    // repo-wide grep for the placeholder host.
    const deadLinkHost = ["example", "com"].join(".");
    expect(content).not.toContain(deadLinkHost);
  });
  it("empty-scope channel card guides the user to DM", () => {
    expect(text(emptyScopeCard("channel"))).toMatch(/direct message/i);
  });
  it("error card shows the given message", () => {
    expect(text(errorCard("temporarily unavailable"))).toContain(
      "temporarily unavailable",
    );
  });

  it("answer card with an answerId offers Helpful / Not helpful submit actions carrying it", () => {
    const att = answerCard({
      answer: "A",
      citations: [],
      disclaimer: "d",
      answerId: "11111111-1111-4111-8111-111111111111",
    });
    const actions = (att.content as { actions: Array<Record<string, unknown>> })
      .actions;
    expect(actions).toHaveLength(2);
    expect(actions.map((a) => a.type)).toEqual([
      "Action.Submit",
      "Action.Submit",
    ]);
    expect(actions.map((a) => a.data)).toEqual([
      {
        kind: "rag-feedback",
        answerId: "11111111-1111-4111-8111-111111111111",
        rating: "helpful",
      },
      {
        kind: "rag-feedback",
        answerId: "11111111-1111-4111-8111-111111111111",
        rating: "not_helpful",
      },
    ]);
  });

  it("answer card without an answerId has no feedback actions", () => {
    const att = answerCard({ answer: "A", citations: [], disclaimer: "d" });
    expect((att.content as { actions?: unknown }).actions).toBeUndefined();
  });

  it("shows a citation's modified date when the API supplies one", () => {
    const att = answerCard({
      answer: "A",
      citations: [
        {
          index: 1,
          title: "Intake SOP",
          documentId: "d1",
          downloadable: false,
          modifiedAt: "2025-11-04",
        },
      ],
      disclaimer: "d",
    });
    expect(text(att)).toContain("Intake SOP (modified 2025-11-04)");
  });
});

describe("cards — sensitivity label", () => {
  it("labels a citation with its sensitivity-label name", () => {
    const att = answerCard({
      answer: "Answer [1].",
      citations: [
        {
          index: 1,
          title: "Intake SOP",
          chunkId: "c",
          score: 1,
          sensitivityLabel: "Internal",
        },
      ],
    } as never);
    expect(text(att)).toContain("Intake SOP [Internal]");
  });

  it("omits the label for a citation without one", () => {
    // An absent label is the strictest case server-side; a default would mislead.
    const att = answerCard({
      answer: "Answer [1].",
      citations: [{ index: 1, title: "Untagged", chunkId: "c", score: 1 }],
    } as never);
    expect(text(att)).toContain("Untagged");
    expect(text(att)).not.toMatch(/Untagged \[/);
  });

  it("answer card shows a citation check for a fabricated citation and an uncited answer", () => {
    const att = answerCard({
      answer: "The rate is 70 cents [5].",
      citations: [],
      disclaimer: "d",
      citationWarnings: [
        { kind: "invalid_citation", indices: [5, 7] },
        { kind: "uncited_answer" },
      ],
    });
    expect(text(att)).toContain("Citation check");
    expect(text(att)).toContain("[5], [7]");
    expect(text(att)).toMatch(/cites no sources/i);
  });
  it("answer card has no citation check without warnings, including from an older API", () => {
    expect(
      text(
        answerCard({
          answer: "A [1]",
          citations: [],
          disclaimer: "d",
          citationWarnings: [],
        }),
      ),
    ).not.toContain("Citation check");
    expect(
      text(answerCard({ answer: "A [1]", citations: [], disclaimer: "d" })),
    ).not.toContain("Citation check");
  });
});

describe("cards — inline code", () => {
  // The generation prompt puts identifiers in backticks. Adaptive Card
  // TextBlock markdown has no inline code, so Teams would show the backticks
  // literally around every identifier.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see text()
  const answerText = (att: any): string => att.content.body[0].text;
  const card = (answer: string) =>
    answerCard({ answer, citations: [], disclaimer: "d" });

  it("drops the backticks of inline code spans but keeps the identifier", () => {
    expect(
      answerText(card("Select `HW-STD-LAPTOP` and set `Request Type` [2].")),
    ).toBe("Select HW-STD-LAPTOP and set Request Type [2].");
  });

  it("leaves an unpaired backtick alone", () => {
    expect(answerText(card("Press the ` key."))).toBe("Press the ` key.");
  });
});

describe("cards — attachment shape", () => {
  it("every card is a plain Adaptive Card attachment (no SDK card factory)", () => {
    for (const att of [
      answerCard({ answer: "A", citations: [], disclaimer: "d" }),
      emptyScopeCard("dm"),
      emptyScopeCard("channel"),
      usageCard(),
      errorCard("e"),
    ]) {
      expect(Object.keys(att).sort()).toEqual(["content", "contentType"]);
      expect(att.contentType).toBe("application/vnd.microsoft.card.adaptive");
      expect((att.content as { type?: string }).type).toBe("AdaptiveCard");
    }
  });
});
