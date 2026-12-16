import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Static guard on the one boot path. No unit test runs an app's `main.ts`,
 * and the e2e harnesses build `CoreDeps` by hand, so a `main.ts` that swapped
 * `bootCore` for the bare `buildCoreDeps` would pass every other check while
 * skipping the startup asserts (the worker would then write chunks with a NULL
 * `tsv` on an unmigrated database). The reverse also holds: `migrate.ts` runs
 * pre-deploy, before the asserted indexes exist, so it must never boot.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

describe("boot path", () => {
  it.each(["api", "mcp", "worker"])(
    "apps/%s/src/main.ts boots through bootCore",
    (app) => {
      const src = read(`apps/${app}/src/main.ts`);
      expect(src).toMatch(/\bawait bootCore\(config, logger\)/);
      expect(src).not.toMatch(/\bbuildCoreDeps\b/);
      expect(src).not.toMatch(
        /\bassert(RequiredIndexes|EmbeddingDimensions)\b/,
      );
    },
  );

  it("packages/db/src/migrate.ts never boots the app graph", () => {
    const src = read("packages/db/src/migrate.ts");
    expect(src).not.toMatch(/@rag\/runtime|\bbootCore\b|assertRequiredIndexes/);
  });
});
