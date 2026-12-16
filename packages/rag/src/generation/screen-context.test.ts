import { describe, expect, it, vi } from "vitest";
import type { ContentScreen, RetrievalResult } from "@rag/core";
import { ComplianceError, EgressPolicy } from "@rag/core";
import {
  screenGenerationContext,
  screenPassages,
  screenQuery,
} from "./screen-context.js";
import {
  ClaudeGenerator,
  GeminiGenerator,
  OpenAIGenerator,
} from "./generator.js";

function chunk(id: string, text: string, title = "SOP"): RetrievalResult {
  return {
    text,
    score: 1,
    denseScore: 1,
    sparseScore: 0,
    document: { id: `doc-${id}`, title, sourceId: "s", metadata: {} },
    chunk: { id, ordinal: 0, headingPath: [] },
  } as unknown as RetrievalResult;
}

const CLEAN = chunk(
  "clean",
  "File the signed agreement in the customer folder.",
);
const SSN = chunk("ssn", "Customer record on file: SSN 123-45-6789.");
const CONTEXTUAL = chunk(
  "ctx",
  "Confirm the Form 1040 refund does not exceed $25,000 before release.",
);

describe("screenGenerationContext", () => {
  it("drops a chunk carrying an identifying pattern and keeps the rest (any policy but off)", async () => {
    for (const policy of ["block", "warn"] as const) {
      const r = await screenGenerationContext(
        "how do we file?",
        [SSN, CLEAN],
        policy,
      );
      expect(r.context).toEqual([CLEAN]);
      expect(r.dropped).toEqual([
        {
          chunkId: "ssn",
          documentId: "doc-ssn",
          patterns: expect.arrayContaining([expect.any(String)]),
        },
      ]);
    }
  });

  // CONTEXTUAL matches only the opt-in `us-tax` set, so these two cases run
  // with it enabled — the configuration a tax deployment uses.
  const WITH_TAX = ["us-identifiers", "us-tax"] as const;

  it("drops a contextual-only match under block, but keeps it (and reports it) under warn", async () => {
    const blocked = await screenGenerationContext(
      "q",
      [CONTEXTUAL, CLEAN],
      "block",
      undefined,
      WITH_TAX,
    );
    expect(blocked.context).toEqual([CLEAN]);

    const onWarn = vi.fn();
    const warned = await screenGenerationContext(
      "q",
      [CONTEXTUAL, CLEAN],
      "warn",
      onWarn,
      WITH_TAX,
    );
    expect(warned.context).toEqual([CONTEXTUAL, CLEAN]);
    expect(onWarn).toHaveBeenCalledWith(
      expect.arrayContaining([expect.any(String)]),
    );
  });

  it("does not treat the contextual chunk as a match with the default sets", async () => {
    const onWarn = vi.fn();
    const r = await screenGenerationContext(
      "q",
      [CONTEXTUAL, CLEAN],
      "block",
      onWarn,
    );
    expect(r.context).toEqual([CONTEXTUAL, CLEAN]);
    expect(onWarn).not.toHaveBeenCalled();
  });

  it("screens the document title too, not only the chunk text", async () => {
    const titled = chunk("t", "Clean body.", "Return for SSN 123-45-6789");
    const r = await screenGenerationContext("q", [titled, CLEAN], "warn");
    expect(r.context).toEqual([CLEAN]);
  });

  it("throws a ComplianceError when the QUESTION itself carries an identifier", async () => {
    await expect(
      screenGenerationContext("what about SSN 123-45-6789?", [CLEAN], "warn"),
    ).rejects.toThrow(ComplianceError);
  });

  it("scans the QUESTION with the configured pattern sets", async () => {
    const taxQuestion = "is the Form 1040 refund of $25,000 approved?";
    // With us-tax enabled a contextual-only question blocks under `block` …
    await expect(
      screenGenerationContext(
        taxQuestion,
        [CLEAN],
        "block",
        undefined,
        WITH_TAX,
      ),
    ).rejects.toThrow(ComplianceError);
    // … and with the default sets it is not a match at all.
    const onWarn = vi.fn();
    const r = await screenGenerationContext(
      taxQuestion,
      [CLEAN],
      "block",
      onWarn,
    );
    expect(r.context).toEqual([CLEAN]);
    expect(onWarn).not.toHaveBeenCalled();
  });

  it("throws a ComplianceError when every chunk is dropped", async () => {
    await expect(screenGenerationContext("q", [SSN], "warn")).rejects.toThrow(
      ComplianceError,
    );
  });

  it("does not scan at all under off", async () => {
    const r = await screenGenerationContext("SSN 123-45-6789", [SSN], "off");
    expect(r.context).toEqual([SSN]);
    expect(r.dropped).toEqual([]);
  });
});

const NAME = "Avery Quillfeather";
/** Hits whenever the text contains NAME. */
const nameScreen: ContentScreen = {
  namesEnabled: true,
  screen: async (text) =>
    text.includes(NAME)
      ? [{ category: "protected-term", locator: "chars:0-18" }]
      : [],
};
const NAMED = chunk("named", `Example: the ${NAME} engagement letter.`);
const TAX_SETS = ["us-identifiers", "us-tax"] as const;

describe("screenPassages", () => {
  it("drops an identifying passage under block and warn, with its labels", async () => {
    for (const policy of ["block", "warn"] as const) {
      const r = await screenPassages(
        [SSN, CLEAN],
        policy,
        undefined,
        undefined,
      );
      expect(r.kept).toEqual([CLEAN]);
      expect(r.dropped).toEqual([
        { chunkId: "ssn", documentId: "doc-ssn", patterns: ["SSN"] },
      ]);
      expect(r.warned).toEqual([]);
    }
  });

  it("drops a contextual-only passage under block, keeps and reports it under warn", async () => {
    const blocked = await screenPassages(
      [CONTEXTUAL, CLEAN],
      "block",
      TAX_SETS,
      undefined,
    );
    expect(blocked.kept).toEqual([CLEAN]);
    expect(blocked.dropped).toEqual([
      { chunkId: "ctx", documentId: "doc-ctx", patterns: ["tax-form+amount"] },
    ]);

    const warned = await screenPassages(
      [CONTEXTUAL, CLEAN],
      "warn",
      TAX_SETS,
      undefined,
    );
    expect(warned.kept).toEqual([CONTEXTUAL, CLEAN]);
    expect(warned.dropped).toEqual([]);
    expect(warned.warned).toEqual(["tax-form+amount"]);
  });

  it("does not scan under off, but still applies the content screen", async () => {
    const r = await screenPassages(
      [SSN, NAMED, CLEAN],
      "off",
      TAX_SETS,
      nameScreen,
    );
    expect(r.kept).toEqual([SSN, CLEAN]);
    expect(r.dropped).toEqual([
      {
        chunkId: "named",
        documentId: "doc-named",
        patterns: ["client-screen:protected-term"],
      },
    ]);
    expect(r.warned).toEqual([]);
  });

  it("labels a client-screen hit as such even when the passage also matches a pattern", async () => {
    const both = chunk("both", `${NAME}: SSN 123-45-6789.`);
    const r = await screenPassages([both], "block", undefined, nameScreen);
    expect(r.dropped).toEqual([
      {
        chunkId: "both",
        documentId: "doc-both",
        patterns: ["client-screen:protected-term"],
      },
    ]);
  });

  it("never throws when every passage is dropped", async () => {
    for (const policy of ["block", "warn", "off"] as const) {
      const r = await screenPassages([NAMED], policy, undefined, nameScreen);
      expect(r.kept).toEqual([]);
      expect(r.dropped).toHaveLength(1);
    }
    expect(
      (await screenPassages([SSN], "block", undefined, undefined)).kept,
    ).toEqual([]);
  });

  it("propagates a throwing content screen (fails closed)", async () => {
    const broken: ContentScreen = {
      namesEnabled: true,
      screen: async () => {
        throw new Error("screen down");
      },
    };
    await expect(
      screenPassages([CLEAN], "off", undefined, broken),
    ).rejects.toThrow("screen down");
  });
});

describe("screenQuery", () => {
  it("refuses an identifier under block and warn, naming the subject", async () => {
    for (const policy of ["block", "warn"] as const) {
      await expect(
        screenQuery("SSN 123-45-6789", { policy, subject: "search query" }),
      ).rejects.toThrow(
        new ComplianceError(
          "Sensitive data detected in the search query (patterns: SSN). " +
            "Remove personal identifiers from the query and search again.",
        ),
      );
      await expect(
        screenQuery("SSN 123-45-6789", { policy, subject: "question" }),
      ).rejects.toThrow(
        new ComplianceError(
          "Sensitive data detected in the question (patterns: SSN). " +
            "Remove personal identifiers from the question and ask again.",
        ),
      );
    }
  });

  it("refuses a contextual-only match under block and reports it under warn", async () => {
    const text = "is the Form 1040 refund of $25,000 approved?";
    await expect(
      screenQuery(text, {
        policy: "block",
        patternSets: TAX_SETS,
        subject: "search query",
      }),
    ).rejects.toThrow(ComplianceError);
    const onWarn = vi.fn();
    expect(
      await screenQuery(text, {
        policy: "warn",
        patternSets: TAX_SETS,
        onSensitiveDetected: onWarn,
        subject: "search query",
      }),
    ).toEqual(["tax-form+amount"]);
    expect(onWarn).toHaveBeenCalledExactlyOnceWith(["tax-form+amount"]);
  });

  it("does not call back for a clean text", async () => {
    const onWarn = vi.fn();
    expect(
      await screenQuery("engagement letter", {
        policy: "warn",
        onSensitiveDetected: onWarn,
        subject: "question",
      }),
    ).toEqual([]);
    expect(onWarn).not.toHaveBeenCalled();
  });

  it("applies the content screen under every policy, including off", async () => {
    for (const policy of ["block", "warn", "off"] as const) {
      await expect(
        screenQuery(`${NAME} engagement`, {
          policy,
          contentScreen: nameScreen,
          subject: "search query",
        }),
      ).rejects.toThrow(
        new ComplianceError(
          "Protected content detected in the search query (content screen: protected-term). " +
            "Remove protected names and identifiers from the query and search again.",
        ),
      );
      await expect(
        screenQuery(`${NAME} engagement`, {
          policy,
          contentScreen: nameScreen,
          subject: "question",
        }),
      ).rejects.toThrow(
        new ComplianceError(
          "Protected content detected in the question (content screen: protected-term). " +
            "Remove protected names and identifiers from the question and ask again.",
        ),
      );
    }
  });

  it("does not scan under off", async () => {
    expect(
      await screenQuery("SSN 123-45-6789", {
        policy: "off",
        subject: "question",
      }),
    ).toEqual([]);
  });
});

describe("screenGenerationContext reporting under warn", () => {
  it("reports the question's patterns first, then the passages', once", async () => {
    const onWarn = vi.fn();
    const penalty = chunk("pen", "The taxpayer owes $4,200 in penalties.");
    await screenGenerationContext(
      "is the Form 1040 refund of $25,000 approved?",
      [penalty, CLEAN],
      "warn",
      onWarn,
      TAX_SETS,
    );
    expect(onWarn).toHaveBeenCalledExactlyOnceWith([
      "tax-form+amount",
      "taxpayer+amount",
    ]);
  });

  it("does not report when the request is refused because every passage dropped", async () => {
    const onWarn = vi.fn();
    await expect(
      screenGenerationContext(
        "is the Form 1040 refund of $25,000 approved?",
        [SSN],
        "warn",
        onWarn,
        TAX_SETS,
      ),
    ).rejects.toThrow(
      "Sensitive data detected in every retrieved passage (1 dropped)",
    );
    expect(onWarn).not.toHaveBeenCalled();
  });

  it("keeps the client-screen wording when every passage is dropped under off", async () => {
    await expect(
      screenGenerationContext(
        "q",
        [NAMED],
        "off",
        undefined,
        undefined,
        nameScreen,
      ),
    ).rejects.toThrow(
      "Protected content in every retrieved passage (1 dropped)",
    );
  });
});

describe("Generator.screen", () => {
  const base = {
    apiKey: "k",
    model: "m",
    egressPolicy: new EgressPolicy([
      "generativelanguage.googleapis.com",
      "api.openai.com",
      "api.anthropic.com",
    ]),
    sensitivePolicy: "warn" as const,
  };

  for (const [name, Gen] of [
    ["gemini", GeminiGenerator],
    ["openai", OpenAIGenerator],
    ["claude", ClaudeGenerator],
  ] as const) {
    it(`${name} screens with its configured policy and reports drops`, async () => {
      const onContextDropped = vi.fn();
      const gen = new Gen({ ...base, onContextDropped });
      expect(await gen.screen("q", [SSN, CLEAN])).toEqual([CLEAN]);
      expect(onContextDropped).toHaveBeenCalledWith([
        expect.objectContaining({ chunkId: "ssn" }),
      ]);
    });
  }
});
