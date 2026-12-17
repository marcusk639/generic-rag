import { defineConfig } from "vitest/config";

/** Local config so this package does not inherit the repo-root project globs. */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    root: import.meta.dirname,
  },
});
