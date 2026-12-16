import { describe, expect, it } from "vitest";
import type { FileLabelReading } from "@rag/core";
import { resolveStartingLabels } from "./label-gate.js";

const DECLARED = "l-declared";
const FILE_A = "l-file-a";
const FILE_B = "l-file-b";
const EXTERNAL = new Map([
  ["guid-a", FILE_A],
  ["guid-b", FILE_B],
]);

const labelled = (
  ids: string[],
  protection: boolean | "unknown" = false,
): FileLabelReading => ({ status: "labelled", externalIds: ids, protection });

describe("resolveStartingLabels — declared", () => {
  it("uses the declared label and ignores any file label", () => {
    expect(
      resolveStartingLabels(
        { labelSource: "declared", declaredLabelId: DECLARED },
        labelled(["guid-a"]),
        EXTERNAL,
      ),
    ).toEqual({ labelIds: [DECLARED], from: "source-declared" });
  });

  it("a source with no declared label has no starting label", () => {
    expect(
      resolveStartingLabels(
        { labelSource: "declared", declaredLabelId: null },
        undefined,
        EXTERNAL,
      ),
    ).toEqual({ labelIds: [], from: "source-declared" });
  });
});

describe.each(["file", "file-required"] as const)(
  "resolveStartingLabels — %s",
  (labelSource) => {
    const source = { labelSource, declaredLabelId: DECLARED };

    it("maps the file's label through the catalogue's external ids, case-insensitively", () => {
      expect(
        resolveStartingLabels(source, labelled(["GUID-A"]), EXTERNAL),
      ).toEqual({ labelIds: [FILE_A], from: "file-label" });
    });

    it("refuses when the connector did not read a label (never falls back)", () => {
      expect(resolveStartingLabels(source, undefined, EXTERNAL)).toMatchObject({
        labelIds: [],
        refusal: "file-label-unreadable",
      });
    });

    it("refuses when reading the label failed (never falls back)", () => {
      expect(
        resolveStartingLabels(
          source,
          { status: "unreadable", reason: "timeout" },
          EXTERNAL,
        ),
      ).toMatchObject({ labelIds: [], refusal: "file-label-unreadable" });
    });

    it("refuses a label id the catalogue does not know", () => {
      expect(
        resolveStartingLabels(source, labelled(["guid-a", "guid-x"]), EXTERNAL),
      ).toMatchObject({ labelIds: [], refusal: "file-label-unknown" });
    });

    it("refuses a label that applies protection", () => {
      expect(
        resolveStartingLabels(source, labelled(["guid-a"], true), EXTERNAL),
      ).toMatchObject({ refusal: "file-label-protected" });
    });

    it("refuses a file the source reports as protected (labels unreadable)", () => {
      expect(
        resolveStartingLabels(
          source,
          { status: "protected", reason: "fileDoubleKeyEncrypted" },
          EXTERNAL,
        ),
      ).toMatchObject({
        labelIds: [],
        refusal: "file-label-protected",
        detail: "fileDoubleKeyEncrypted",
      });
    });

    it("unknown protection is not itself a refusal (parse failure quarantines)", () => {
      expect(
        resolveStartingLabels(
          source,
          labelled(["guid-a"], "unknown"),
          EXTERNAL,
        ),
      ).toEqual({ labelIds: [FILE_A], from: "file-label" });
    });

    it("keeps every label a file carries, so each must be allowed", () => {
      expect(
        resolveStartingLabels(source, labelled(["guid-a", "guid-b"]), EXTERNAL),
      ).toEqual({ labelIds: [FILE_A, FILE_B], from: "file-label" });
    });
  },
);

describe("resolveStartingLabels — an unlabelled file", () => {
  it("file: falls back to the declared label", () => {
    expect(
      resolveStartingLabels(
        { labelSource: "file", declaredLabelId: DECLARED },
        { status: "unlabelled" },
        EXTERNAL,
      ),
    ).toEqual({ labelIds: [DECLARED], from: "source-declared" });
  });

  it("file with no declared label: no starting label", () => {
    expect(
      resolveStartingLabels(
        { labelSource: "file", declaredLabelId: null },
        { status: "unlabelled" },
        EXTERNAL,
      ),
    ).toEqual({ labelIds: [], from: "source-declared" });
  });

  it("file-required: refuses", () => {
    expect(
      resolveStartingLabels(
        { labelSource: "file-required", declaredLabelId: DECLARED },
        { status: "unlabelled" },
        EXTERNAL,
      ),
    ).toMatchObject({ labelIds: [], refusal: "file-label-missing" });
  });
});

describe("resolveStartingLabels — a malformed label source", () => {
  it("an unknown label_source refuses rather than defaulting", () => {
    expect(
      resolveStartingLabels(
        { labelSource: "bogus" as never, declaredLabelId: DECLARED },
        undefined,
        EXTERNAL,
      ),
    ).toMatchObject({ labelIds: [], refusal: "no-label" });
  });
});
