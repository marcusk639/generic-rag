import { describe, expect, it } from "vitest";
import {
  buildLabelGateContext,
  isPolicyTightening,
  servableLabelIds,
  labelRefusal,
  normalizeLabelName,
  parseNeverAllowLabels,
  policyWriteViolations,
  type SensitivityLabelRef,
} from "./labels.js";

const OPEN: SensitivityLabelRef = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Open",
  rank: 0,
  retired: false,
};
const INTERNAL: SensitivityLabelRef = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Internal",
  rank: 10,
  retired: false,
};
const RETIRED: SensitivityLabelRef = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Old",
  rank: 5,
  retired: true,
};
const SECRET: SensitivityLabelRef = {
  id: "44444444-4444-4444-8444-444444444444",
  name: "Secret",
  rank: 40,
  retired: false,
};

const ALL = [OPEN, INTERNAL, RETIRED, SECRET];

function ctx(
  allowed: readonly SensitivityLabelRef[] | null,
  neverAllow: readonly string[] = [],
) {
  return buildLabelGateContext({
    labels: ALL,
    policy:
      allowed === null
        ? null
        : {
            version: 1,
            allowedLabelIds: allowed.map((l) => l.id),
            identifierEscalationLabelId: null,
            termEscalationLabelId: null,
          },
    neverAllow,
  });
}

describe("parseNeverAllowLabels", () => {
  it("is empty when unset or blank", () => {
    expect(parseNeverAllowLabels(undefined)).toEqual([]);
    expect(parseNeverAllowLabels("  ")).toEqual([]);
  });

  it("splits on commas, trims, lower-cases and de-duplicates", () => {
    expect(parseNeverAllowLabels(" Secret, restricted ,SECRET,,")).toEqual([
      "secret",
      "restricted",
    ]);
  });

  it("rejects a name longer than a label name may be", () => {
    expect(() => parseNeverAllowLabels("x".repeat(201))).toThrow(
      /LABELS_NEVER_ALLOW/,
    );
  });
});

describe("normalizeLabelName", () => {
  it("compares names case-insensitively and ignores surrounding space", () => {
    expect(normalizeLabelName("  Secret ")).toBe("secret");
  });

  it("applies Unicode NFKC before case folding, so look-alike forms match", () => {
    // Fullwidth letters and a compatibility ligature fold to plain ASCII.
    expect(normalizeLabelName("ＳＥＣＲＥＴ")).toBe("secret");
    expect(normalizeLabelName("ﬁnance")).toBe("finance");
    // Composed and decomposed forms are one name.
    expect(normalizeLabelName("Cafe\u0301")).toBe(normalizeLabelName("Café"));
  });
});

describe("labelRefusal", () => {
  it("allows a label in the current allow-list", () => {
    expect(labelRefusal(OPEN.id, ctx([OPEN]))).toBeNull();
  });

  it("refuses when there is no policy at all", () => {
    expect(labelRefusal(OPEN.id, ctx(null))).toBe("no-policy");
  });

  it("refuses everything under an empty allow-list", () => {
    expect(labelRefusal(OPEN.id, ctx([]))).toBe("not-allowed");
  });

  it("refuses a label that is not in the allow-list", () => {
    expect(labelRefusal(INTERNAL.id, ctx([OPEN]))).toBe("not-allowed");
  });

  it("refuses a missing label", () => {
    expect(labelRefusal(null, ctx([OPEN]))).toBe("no-label");
  });

  it("refuses an id that is not in the catalogue", () => {
    expect(
      labelRefusal("99999999-9999-4999-8999-999999999999", ctx([OPEN])),
    ).toBe("unknown-label");
  });

  it("refuses a retired label even if a stored policy lists it", () => {
    expect(labelRefusal(RETIRED.id, ctx([OPEN, RETIRED]))).toBe("retired");
  });

  it("refuses a never-allow label even if a stored policy lists it", () => {
    expect(labelRefusal(SECRET.id, ctx([OPEN, SECRET], ["secret"]))).toBe(
      "never-allow",
    );
  });
});

describe("policyWriteViolations", () => {
  const labels = ALL;

  it("accepts an allow-list of live, catalogued, permitted labels", () => {
    expect(
      policyWriteViolations(
        {
          allowedLabelIds: [OPEN.id, INTERNAL.id],
          identifierEscalationLabelId: SECRET.id,
          termEscalationLabelId: INTERNAL.id,
        },
        labels,
        [],
      ),
    ).toEqual([]);
  });

  it("rejects allowing a never-allow label, whatever its case", () => {
    expect(
      policyWriteViolations(
        {
          allowedLabelIds: [OPEN.id, SECRET.id],
          identifierEscalationLabelId: null,
          termEscalationLabelId: null,
        },
        labels,
        ["secret"],
      ),
    ).toEqual([{ labelId: SECRET.id, problem: "never-allow" }]);
  });

  it("rejects allowing a retired or unknown label", () => {
    const unknown = "99999999-9999-4999-8999-999999999999";
    expect(
      policyWriteViolations(
        {
          allowedLabelIds: [RETIRED.id, unknown],
          identifierEscalationLabelId: null,
          termEscalationLabelId: null,
        },
        labels,
        [],
      ),
    ).toEqual([
      { labelId: RETIRED.id, problem: "retired" },
      { labelId: unknown, problem: "unknown" },
    ]);
  });

  it("rejects a retired or unknown escalation label but allows a never-allow one", () => {
    // Escalating TO a never-allow label is how a deployment refuses every
    // identifier hit; it must stay configurable.
    expect(
      policyWriteViolations(
        {
          allowedLabelIds: [OPEN.id],
          identifierEscalationLabelId: SECRET.id,
          termEscalationLabelId: RETIRED.id,
        },
        labels,
        ["secret"],
      ),
    ).toEqual([{ labelId: RETIRED.id, problem: "retired" }]);
  });
});

describe("servableLabelIds", () => {
  it("drops retired and never-allow labels from the stored allow-list", () => {
    expect(
      servableLabelIds(ctx([OPEN, RETIRED, SECRET, INTERNAL], ["secret"])),
    ).toEqual([OPEN.id, INTERNAL.id]);
  });

  it("is empty with no policy", () => {
    expect(servableLabelIds(ctx(null))).toEqual([]);
  });
});

describe("isPolicyTightening", () => {
  it("is a tightening when a label leaves the allow-list", () => {
    expect(isPolicyTightening(["a", "b"], ["a"])).toBe(true);
    expect(isPolicyTightening(["a"], [])).toBe(true);
  });

  it("is not a tightening when labels are only added, or on the first policy", () => {
    expect(isPolicyTightening(["a"], ["a", "b"])).toBe(false);
    expect(isPolicyTightening(null, [])).toBe(false);
  });
});
