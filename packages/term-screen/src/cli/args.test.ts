import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIST_FILE_SUFFIXES, parseBuildArgs } from "./args.js";

describe("parseBuildArgs", () => {
  it("requires --columns: there is no default name column", () => {
    expect(() =>
      parseBuildArgs(["--out", "x.term-list.json", "a.csv"]),
    ).toThrow(/--columns/);
  });

  it("refuses an empty --columns list", () => {
    expect(() =>
      parseBuildArgs(["--out", "x.term-list.json", "--columns", ",", "a.csv"]),
    ).toThrow(/--columns/);
  });

  it("accepts the neutral and the legacy gitignored suffixes", () => {
    for (const out of ["x.term-list.json", "x.client-dictionary.json"]) {
      expect(
        parseBuildArgs(["--out", out, "--columns", "NAME,ALIAS", "a.csv"]),
      ).toEqual({
        out,
        columns: ["NAME", "ALIAS"],
        force: false,
        inputs: ["a.csv"],
      });
    }
  });

  it("refuses any other output name, which .gitignore would not exclude", () => {
    expect(() =>
      parseBuildArgs(["--out", "x.json", "--columns", "NAME", "a.csv"]),
    ).toThrow(/must end in/);
  });

  it("refuses missing inputs, unknown flags and flags without values", () => {
    expect(() =>
      parseBuildArgs(["--out", "x.term-list.json", "--columns", "NAME"]),
    ).toThrow(/usage/);
    expect(() =>
      parseBuildArgs(["--bogus", "--out", "x.term-list.json"]),
    ).toThrow(/unknown flag/);
    expect(() => parseBuildArgs(["--out", "--force"])).toThrow(/needs a value/);
  });

  it("passes --force through", () => {
    expect(
      parseBuildArgs([
        "--force",
        "--out",
        "x.term-list.json",
        "--columns",
        "NAME",
        "a.csv",
        "b.csv",
      ]),
    ).toMatchObject({ force: true, inputs: ["a.csv", "b.csv"] });
  });
});

describe("LIST_FILE_SUFFIXES", () => {
  it("are all excluded by the repo .gitignore", () => {
    const gitignore = readFileSync(
      fileURLToPath(new URL("../../../../.gitignore", import.meta.url)),
      "utf8",
    ).split(/\r?\n/);
    for (const suffix of LIST_FILE_SUFFIXES) {
      expect(gitignore).toContain(`*${suffix}`);
    }
  });
});
