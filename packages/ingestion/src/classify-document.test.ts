import { describe, expect, it } from "vitest";
import {
  buildLabelGateContext,
  type LabelPolicySnapshot,
  type SensitivityLabelRef,
} from "@rag/core";
import { classifyDocument } from "./classify-document.js";

// Neutral fake labels. Ranks order escalation only; "Personal" sits outside
// the ladder (low rank, never allowed) to pin the non-ladder rule.
const L = (id: string, name: string, rank: number, retired = false) =>
  ({ id, name, rank, retired }) satisfies SensitivityLabelRef;
const OPEN = L("l-open", "Open", 0);
const INTERNAL = L("l-internal", "Internal", 10);
const PERSONAL = L("l-personal", "Personal", 5);
const RESTRICTED = L("l-restricted", "Restricted", 30);
const SECRET = L("l-secret", "Secret", 40);
const OLD = L("l-old", "Old", 1, true);
const LABELS = [OPEN, INTERNAL, PERSONAL, RESTRICTED, SECRET, OLD];

function policy(
  allowed: SensitivityLabelRef[],
  esc: {
    identifier?: SensitivityLabelRef | null;
    term?: SensitivityLabelRef | null;
  } = {},
): LabelPolicySnapshot {
  return {
    version: 3,
    allowedLabelIds: allowed.map((l) => l.id),
    identifierEscalationLabelId:
      esc.identifier === undefined ? SECRET.id : (esc.identifier?.id ?? null),
    termEscalationLabelId:
      esc.term === undefined ? RESTRICTED.id : (esc.term?.id ?? null),
  };
}

const ctx = (p: LabelPolicySnapshot | null, neverAllow: string[] = []) =>
  buildLabelGateContext({ labels: LABELS, policy: p, neverAllow });

const ssn = [{ kind: "ssn", count: 1 }] as never;

describe("classifyDocument — refusal matrix", () => {
  it("admits a document whose declared label is allowed and nothing fired", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      ctx: ctx(policy([OPEN])),
    });
    expect(c).toMatchObject({
      quarantine: false,
      refusal: null,
      label: OPEN,
      gateLabelIds: [OPEN.id],
      reasons: ["source-declared"],
    });
  });

  it("refuses when no policy has been written (fail closed)", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      ctx: ctx(null),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "no-policy" });
  });

  it("refuses everything under an empty allow-list", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      ctx: ctx(policy([])),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "not-allowed" });
  });

  it("refuses a label the policy does not allow", () => {
    const c = classifyDocument({
      startingLabelIds: [INTERNAL.id],
      startingFrom: "source-declared",
      ctx: ctx(policy([OPEN])),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "not-allowed" });
  });

  it("refuses a retired label even when the stored policy lists it", () => {
    const c = classifyDocument({
      startingLabelIds: [OLD.id],
      startingFrom: "source-declared",
      ctx: ctx(policy([OPEN, OLD])),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "retired" });
  });

  it("refuses a never-allow label even when the stored policy lists it", () => {
    const c = classifyDocument({
      startingLabelIds: [INTERNAL.id],
      startingFrom: "source-declared",
      ctx: ctx(policy([OPEN, INTERNAL]), ["internal"]),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "never-allow" });
  });

  it("refuses a document from a source with no usable label", () => {
    const c = classifyDocument({
      startingLabelIds: [],
      startingFrom: "source-declared",
      ctx: ctx(policy([OPEN])),
    });
    expect(c).toMatchObject({
      quarantine: true,
      refusal: "no-label",
      label: null,
      reasons: ["unlabelled-source"],
    });
  });

  it("carries a starting-label refusal from file-label resolution", () => {
    const c = classifyDocument({
      startingLabelIds: [],
      startingFrom: "file-label",
      startingRefusal: "file-label-unreadable",
      ctx: ctx(policy([OPEN])),
    });
    expect(c).toMatchObject({
      quarantine: true,
      refusal: "file-label-unreadable",
    });
  });
});

describe("classifyDocument — escalation", () => {
  it("an identifier hit escalates to the identifier label and refuses when it is not allowed", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      redactionFindings: ssn,
      ctx: ctx(policy([OPEN])),
    });
    expect(c).toMatchObject({
      quarantine: true,
      refusal: "not-allowed",
      label: SECRET,
      gateLabelIds: [OPEN.id, SECRET.id],
      reasons: ["source-declared", "identifier-found"],
    });
  });

  it("an identifier hit is admitted when the policy allows its escalation label", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      redactionFindings: ssn,
      ctx: ctx(policy([OPEN, SECRET])),
    });
    expect(c).toMatchObject({ quarantine: false, label: SECRET });
  });

  it("a content-screen identifier escalates like a redacted one", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      contentScreenCategories: ["ein"],
      ctx: ctx(policy([OPEN])),
    });
    expect(c.reasons).toContain("screen-identifier-found");
    expect(c).toMatchObject({ quarantine: true, label: SECRET });
  });

  it("a protected term or semantic finding escalates to the term label", () => {
    for (const evidence of [
      { contentScreenCategories: ["protected-term"] as const },
      { semanticContextDetected: true },
    ]) {
      const c = classifyDocument({
        startingLabelIds: [OPEN.id],
        startingFrom: "source-declared",
        ...evidence,
        ctx: ctx(policy([OPEN])),
      });
      expect(c).toMatchObject({ quarantine: true, label: RESTRICTED });
    }
  });

  it("a detector with no escalation label configured refuses", () => {
    expect(
      classifyDocument({
        startingLabelIds: [OPEN.id],
        startingFrom: "source-declared",
        redactionFindings: ssn,
        ctx: ctx(policy([OPEN, SECRET], { identifier: null })),
      }),
    ).toMatchObject({
      quarantine: true,
      refusal: "no-identifier-escalation-label",
    });
    expect(
      classifyDocument({
        startingLabelIds: [OPEN.id],
        startingFrom: "source-declared",
        contentScreenCategories: ["protected-term"],
        ctx: ctx(policy([OPEN, RESTRICTED], { term: null })),
      }),
    ).toMatchObject({ quarantine: true, refusal: "no-term-escalation-label" });
  });

  it("a detector without an escalation label does NOT refuse when it did not fire", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      ctx: ctx(policy([OPEN], { identifier: null, term: null })),
    });
    expect(c.quarantine).toBe(false);
  });

  it("escalating to an allowed label never admits a refused starting label", () => {
    // Personal is outside the ladder and not allowed; Secret is allowed and
    // ranks higher. The evidence must not launder the starting label.
    const c = classifyDocument({
      startingLabelIds: [PERSONAL.id],
      startingFrom: "source-declared",
      redactionFindings: ssn,
      ctx: ctx(policy([OPEN, SECRET])),
    });
    expect(c).toMatchObject({
      quarantine: true,
      refusal: "not-allowed",
      label: SECRET,
    });
  });

  it("a lower-ranked escalation label is still checked, though the final label stays higher", () => {
    const c = classifyDocument({
      startingLabelIds: [SECRET.id],
      startingFrom: "source-declared",
      contentScreenCategories: ["protected-term"],
      ctx: ctx(policy([SECRET], { term: PERSONAL })),
    });
    expect(c).toMatchObject({
      quarantine: true,
      refusal: "not-allowed",
      label: SECRET,
      gateLabelIds: [SECRET.id, PERSONAL.id],
    });
  });

  it("an `account` redaction alone is not an identifier hit", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      redactionFindings: [{ kind: "account", count: 3 }] as never,
      ctx: ctx(policy([OPEN])),
    });
    expect(c.quarantine).toBe(false);
  });
});

describe("classifyDocument — screen-failed is never relaxable", () => {
  it("refuses even when every label involved is allowed", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      contentScreenCategories: ["screen-failed"],
      ctx: ctx(policy([OPEN, SECRET, RESTRICTED])),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "screen-failed" });
    expect(c.reasons).toContain("screen-failed");
  });

  it("refuses with no escalation labels configured at all", () => {
    const c = classifyDocument({
      startingLabelIds: [OPEN.id],
      startingFrom: "source-declared",
      contentScreenCategories: ["screen-failed"],
      ctx: ctx(policy([OPEN], { identifier: null, term: null })),
    });
    expect(c).toMatchObject({ quarantine: true, refusal: "screen-failed" });
  });
});
