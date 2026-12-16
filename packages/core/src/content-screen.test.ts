import { describe, expect, it, vi } from "vitest";
import {
  contentScreenCategories,
  screenTexts,
  type ContentScreen,
  type ContentScreenHit,
} from "./content-screen.js";

const HIT: ContentScreenHit = {
  category: "protected-term",
  locator: "chars:0-4",
};

describe("screenTexts", () => {
  it("screens one by one when the provider has no batch form", async () => {
    const screen: ContentScreen = {
      namesEnabled: true,
      screen: vi.fn(async (t: string) => (t === "bad" ? [HIT] : [])),
    };
    await expect(screenTexts(screen, ["ok", "bad"])).resolves.toEqual([
      [],
      [HIT],
    ]);
  });

  it("uses the batch form when the provider has one", async () => {
    const single = vi.fn(async () => []);
    const screen: ContentScreen = {
      namesEnabled: true,
      screen: single,
      screenMany: vi.fn(async (ts: readonly string[]) => ts.map(() => [HIT])),
    };
    await expect(screenTexts(screen, ["a", "b"])).resolves.toEqual([
      [HIT],
      [HIT],
    ]);
    expect(single).not.toHaveBeenCalled();
  });

  it("refuses a batch answer whose count does not match the input", async () => {
    const screen: ContentScreen = {
      namesEnabled: true,
      screen: async () => [],
      screenMany: async () => [[]],
    };
    await expect(screenTexts(screen, ["a", "b"])).rejects.toThrow(
      /count mismatch/,
    );
  });

  it("propagates a rejecting provider", async () => {
    const screen: ContentScreen = {
      namesEnabled: false,
      screen: async () => {
        throw new Error("down");
      },
    };
    await expect(screenTexts(screen, ["a"])).rejects.toThrow("down");
  });

  it("does not call the provider for no texts", async () => {
    const screenMany = vi.fn();
    await expect(
      screenTexts({ namesEnabled: true, screen: vi.fn(), screenMany }, []),
    ).resolves.toEqual([]);
    expect(screenMany).not.toHaveBeenCalled();
  });
});

describe("contentScreenCategories", () => {
  it("returns distinct sorted categories", () => {
    expect(
      contentScreenCategories([
        HIT,
        { category: "ssn", locator: "chars:1-2" },
        HIT,
      ]),
    ).toEqual(["protected-term", "ssn"]);
  });
});
