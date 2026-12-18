import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTempFile } from "./temp-file.js";

describe("createTempFile", () => {
  it("writes a 0600 file and removes it", async () => {
    const f = await createTempFile("hello");
    expect(readFileSync(f.path, "utf8")).toBe("hello");
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    await f.remove();
    expect(existsSync(f.path)).toBe(false);
    await f.remove();
  });
});
