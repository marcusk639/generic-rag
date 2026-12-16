import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadGoldSet, validateGoldSet } from "../eval/gold-set.js";

describe("loadGoldSet", () => {
  it("returns the built-in empty set when no path is given", async () => {
    expect(await loadGoldSet(undefined)).toEqual([]);
  });

  it("loads a user-supplied JSON array that then validates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gold-set-"));
    const path = join(dir, "gold.json");
    await writeFile(
      path,
      JSON.stringify([
        {
          id: "gold-q-001",
          query: "What does the intake checklist require?",
          relevant: ["doc-a"],
          tier: "tier1-automatable",
        },
      ]),
    );
    const set = await loadGoldSet(path);
    expect(set).toHaveLength(1);
    expect(validateGoldSet(set)).toEqual([]);
  });

  it("throws on a missing file instead of reading as an empty set", async () => {
    await expect(loadGoldSet("/nonexistent/gold.json")).rejects.toThrow();
  });

  it("throws when the file is not a JSON array", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gold-set-"));
    const path = join(dir, "gold.json");
    await writeFile(path, "{}");
    await expect(loadGoldSet(path)).rejects.toThrow(/JSON array/);
  });
});
