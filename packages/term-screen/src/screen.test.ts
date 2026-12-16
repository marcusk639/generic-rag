import { describe, expect, it } from "vitest";
import { buildTermDictionary } from "./dictionary.js";
import { createItemScreen } from "./screen.js";
import type { ContentResolver, OcrEngine, ResolvedContent } from "./types.js";

/** Synthetic seeds. The artifact test below asserts none of them leak. */
const SEEDS = {
  ssn: "078-05-1120",
  ein: "12-3456789",
  routing: "123456780",
  name: "Avery Quillfeather",
};

const dictionary = buildTermDictionary([
  { first: "Avery", last: "Quillfeather" },
]);

const UNREADABLE_HIT = { category: "image-unreadable", locator: "image" };
const IMAGE_WITH_TEXT = new Uint8Array([1, 2, 3]);
const IMAGE_UNREADABLE = new Uint8Array([9, 9, 9]);

const fakeOcr: OcrEngine = {
  async recognize(image) {
    if (image === IMAGE_WITH_TEXT)
      return { text: `Screenshot: ${SEEDS.name}`, confidence: 95 };
    throw new Error("cannot decode");
  },
};

function resolverFrom(map: Record<string, ResolvedContent>): ContentResolver {
  return async (ref) => {
    const c = map[ref];
    if (!c) throw new Error(`no content for ${ref}`);
    return c;
  };
}

const content: Record<string, ResolvedContent> = {
  clean: { kind: "text", text: "Step 1: open the engagement template." },
  ssn: { kind: "text", text: `Spouse SSN ${SEEDS.ssn}` },
  mixed: {
    kind: "text",
    text: `${SEEDS.name}, EIN ${SEEDS.ein}, routing ${SEEDS.routing}`,
  },
  img: { kind: "image", bytes: IMAGE_WITH_TEXT },
  badimg: { kind: "image", bytes: IMAGE_UNREADABLE },
};

const screen = createItemScreen({
  dictionary,
  ocr: fakeOcr,
  resolve: resolverFrom(content),
});

describe("createItemScreen", () => {
  it("refuses to start without a term list", () => {
    expect(() =>
      createItemScreen({
        dictionary: undefined as never,
        ocr: fakeOcr,
        resolve: resolverFrom({}),
      }),
    ).toThrow(/term list/);
  });

  it("returns clean for content with no known pattern", async () => {
    const out = await screen.screen({
      items: [{ item_id: "a", content_ref: "clean" }],
    });
    expect(out).toEqual({ results: [{ item_id: "a", verdict: "clean" }] });
  });

  it("returns hit with category and locator for each finding", async () => {
    const out = await screen.screen({
      items: [{ item_id: "m", content_ref: "mixed" }],
    });
    const r = out.results[0]!;
    expect(r.verdict).toBe("hit");
    expect(r.hits!.map((h) => h.category).sort()).toEqual([
      "bank",
      "ein",
      "protected-term",
    ]);
    for (const h of r.hits!) expect(h.locator).toMatch(/^chars:\d+-\d+$/);
  });

  it("screens text inside images after OCR, with ocr-prefixed locators", async () => {
    const out = await screen.screen({
      items: [{ item_id: "i", content_ref: "img" }],
    });
    expect(out.results[0]!.verdict).toBe("hit");
    expect(out.results[0]!.hits).toEqual([
      {
        category: "protected-term",
        locator: expect.stringMatching(/^ocr:chars:/),
      },
    ]);
  });

  it("treats an image that cannot be OCR'd as a hit", async () => {
    const out = await screen.screen({
      items: [{ item_id: "b", content_ref: "badimg" }],
    });
    expect(out.results[0]).toEqual({
      item_id: "b",
      verdict: "hit",
      hits: [{ category: "image-unreadable", locator: "image" }],
    });
  });

  it("treats an image whose OCR yields no letters or digits as unreadable", async () => {
    const blank = createItemScreen({
      dictionary,
      ocr: { recognize: async () => ({ text: "  \n ~ ", confidence: 95 }) },
      resolve: resolverFrom({ img: { kind: "image", bytes: IMAGE_WITH_TEXT } }),
    });
    const out = await blank.screen({
      items: [{ item_id: "i", content_ref: "img" }],
    });
    expect(out.results[0]!.hits).toEqual([
      { category: "image-unreadable", locator: "image" },
    ]);
  });

  it("treats a low-confidence OCR read as unreadable", async () => {
    const blurry = createItemScreen({
      dictionary,
      ocr: {
        recognize: async () => ({ text: "Cl1ent: Av3ry", confidence: 31 }),
      },
      resolve: resolverFrom({ img: { kind: "image", bytes: IMAGE_WITH_TEXT } }),
    });
    const out = await blurry.screen({
      items: [{ item_id: "i", content_ref: "img" }],
    });
    expect(out.results[0]!.hits).toEqual([UNREADABLE_HIT]);
  });

  it("fails closed on empty or symbol-only text, which is what failed extraction looks like", async () => {
    const s2 = createItemScreen({
      dictionary,
      ocr: fakeOcr,
      resolve: resolverFrom({
        empty: { kind: "text", text: "" },
        sym: { kind: "text", text: " \n\t -- " },
      }),
    });
    const out = await s2.screen({
      items: [
        { item_id: "e", content_ref: "empty" },
        { item_id: "s", content_ref: "sym" },
      ],
    });
    expect(out.results.map((r) => r.verdict)).toEqual([
      "error-treated-as-hit",
      "error-treated-as-hit",
    ]);
  });

  it("fails closed when an item exceeds its time limit", async () => {
    const slow = createItemScreen({
      dictionary,
      ocr: fakeOcr,
      itemTimeoutMs: 20,
      resolve: () => new Promise(() => {}),
    });
    const out = await slow.screen({
      items: [{ item_id: "t", content_ref: "x" }],
    });
    expect(out.results[0]).toEqual({
      item_id: "t",
      verdict: "error-treated-as-hit",
    });
  });

  it("rejects duplicate item_ids", async () => {
    await expect(
      screen.screen({
        items: [
          { item_id: "d", content_ref: "ssn" },
          { item_id: "d", content_ref: "clean" },
        ],
      }),
    ).rejects.toThrow(/duplicate/);
  });

  it("keeps result order with more items than workers, and handles no items", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `n${i}`);
    const out = await screen.screen({
      items: ids.map((id, i) => ({
        item_id: id,
        content_ref: i % 2 ? "ssn" : "clean",
      })),
    });
    expect(out.results.map((r) => r.item_id)).toEqual(ids);
    expect(out.results.map((r) => r.verdict)).toEqual(
      ids.map((_, i) => (i % 2 ? "hit" : "clean")),
    );
    expect(await screen.screen({ items: [] })).toEqual({ results: [] });
  });

  it("fails closed when content cannot be resolved", async () => {
    const out = await screen.screen({
      items: [{ item_id: "x", content_ref: "missing" }],
    });
    expect(out.results[0]).toEqual({
      item_id: "x",
      verdict: "error-treated-as-hit",
    });
  });

  it("fails closed on a malformed item without failing its neighbours", async () => {
    const out = await screen.screen({
      items: [
        { item_id: "ok", content_ref: "clean" },
        { item_id: "bad" } as never,
      ],
    });
    expect(out.results).toEqual([
      { item_id: "ok", verdict: "clean" },
      { item_id: "bad", verdict: "error-treated-as-hit" },
    ]);
  });

  it("rejects input that is not { items: [...] }", async () => {
    await expect(screen.screen({} as never)).rejects.toThrow(/items/);
  });

  it("NEGATIVE ON THE ARTIFACT: output never contains a seeded identifier", async () => {
    const out = await screen.screen({
      items: Object.keys(content).map((k) => ({ item_id: k, content_ref: k })),
    });
    const artifact = JSON.stringify(out);
    for (const seed of Object.values(SEEDS)) {
      expect(artifact).not.toContain(seed);
    }
    expect(artifact).not.toContain(SEEDS.routing);
  });
});

describe("createTextScreen", () => {
  it("screens names and identifiers when a dictionary is loaded", async () => {
    const { createTextScreen } = await import("./screen.js");
    const ts = createTextScreen({ dictionary });
    expect(ts.namesEnabled).toBe(true);
    expect(
      ts
        .screen(`${SEEDS.name} SSN ${SEEDS.ssn}`)
        .map((h) => h.category)
        .sort(),
    ).toEqual(["protected-term", "ssn"]);
  });

  it("screens identifiers only, and says so, without a dictionary", async () => {
    const { createTextScreen } = await import("./screen.js");
    const ts = createTextScreen({});
    expect(ts.namesEnabled).toBe(false);
    expect(
      ts.screen(`${SEEDS.name} SSN ${SEEDS.ssn}`).map((h) => h.category),
    ).toEqual(["ssn"]);
  });
});
