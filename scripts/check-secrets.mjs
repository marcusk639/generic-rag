#!/usr/bin/env node
// Secret scan: blocks content containing API-key/token/private-key material.
// Dependencies: tsx (a root devDependency) to load the shared patterns.
//
// Modes: staged (default in pre-commit) checks staged content; tree checks every
// tracked file's working-tree content, used when nothing is staged or with --all.
// A staged-only check silently passes when run outside a commit — it inspects
// zero files and exits 0 — which is how the db-safety fixtures below went
// unscanned for weeks.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// The patterns are single-sourced in @rag/core (consumer-prompt screening
// uses the same list). Loaded from the TypeScript source through tsx's scoped
// loader, so the hook works on an unbuilt checkout.
const { tsImport } = await import("tsx/esm/api");
const { SECRET_PATTERNS } = await tsImport(
  "../packages/core/src/secret-patterns.ts",
  import.meta.url,
);
const PATTERNS = SECRET_PATTERNS;

// Paths where key-shaped strings are legitimately discussed (docs, fixtures).
const ALLOWLIST = [
  /^docs\//,
  /\.test\.(ts|tsx|mjs)$/,
  /^packages\/test-fixtures\//,
  // Fixtures for `assertDestructiveTestTarget`, the guard that refuses to run
  // destructive tests against a non-local database. It must assert on BOTH
  // local URLs (allowed) and deliberately remote ones (rejected), so it
  // necessarily contains non-local credential-shaped strings. Allowlisted by
  // exact path rather than widening the list to every *.spec.ts.
  /^tests\/e2e\/src\/specs\/db-safety\.spec\.ts$/,
];

function stagedFiles() {
  const out = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACM"],
    {
      encoding: "utf-8",
    },
  );
  return out.trim().split("\n").filter(Boolean);
}

function stagedContent(file) {
  try {
    return execFileSync("git", ["show", `:${file}`], {
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null; // binary, deleted, or unreadable — skip
  }
}

function trackedFiles() {
  return execFileSync("git", ["ls-files"], { encoding: "utf-8" })
    .trim()
    .split("\n")
    .filter(Boolean);
}

function workingContent(file) {
  try {
    return readFileSync(file, "utf-8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    unreadable.push({ file, reason: String(err?.code ?? err?.message) });
    return null;
  }
}

const unreadable = [];
const forceAll = process.argv.includes("--all");
const staged = forceAll ? [] : stagedFiles();
const useStaged = staged.length > 0;
const files = useStaged ? staged : trackedFiles();
const readContent = useStaged ? stagedContent : workingContent;

let blocked = false;
for (const file of files) {
  if (ALLOWLIST.some((re) => re.test(file))) continue;
  const content = readContent(file);
  if (content === null) continue;
  const lines = content.split("\n");
  for (const { regex, description } of PATTERNS) {
    lines.forEach((line, i) => {
      if (regex.test(line)) {
        blocked = true;
        console.error(`  BLOCKED: ${description} in ${file}:${i + 1}`);
      }
    });
  }
}

if (unreadable.length > 0) {
  console.error(
    `\n  BLOCKED: ${unreadable.length} file(s) could not be read, so they were never scanned:`,
  );
  for (const u of unreadable) console.error(`    ${u.file}: ${u.reason}`);
  blocked = true;
}

if (blocked) {
  console.error(
    "\n  Remove secrets before committing. Use .env for local secrets.\n",
  );
  process.exit(1);
}
