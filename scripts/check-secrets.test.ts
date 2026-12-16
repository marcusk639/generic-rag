import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The secret patterns moved into @rag/core (consumer-prompt screening shares
 * them) and the pre-commit script now loads them through tsx. A broken import
 * would not fail quietly — but a script that loads an EMPTY list would, so
 * this runs the real script against a throwaway repository both ways.
 */
const SCRIPT = resolve(__dirname, "check-secrets.mjs");
const dirs: string[] = [];

// Git exports GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE and friends to hook processes.
// When this suite runs inside a pre-push hook, inheriting them would make `git init`
// and `git add` act on the REAL repository instead of the temp dir (it emptied a
// worktree index and set core.bare=true). Strip every GIT_* variable.
function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
}

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "check-secrets-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv() });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("check-secrets.mjs", () => {
  it("blocks a staged key using the shared patterns", () => {
    const dir = repoWith({ "leak.txt": `key=sk-ant-${"q".repeat(10)}\n` });
    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: dir,
      env: gitEnv(),
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Anthropic API key in leak.txt:1");
  });

  it("passes a clean staged file", () => {
    const dir = repoWith({ "ok.txt": "nothing to see\n" });
    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: dir,
      env: gitEnv(),
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});

describe("check-secrets fixtures under an inherited git environment", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env))
      if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it("never touches the repository named by GIT_DIR", () => {
    const decoy = mkdtempSync(join(tmpdir(), "check-secrets-decoy-"));
    dirs.push(decoy);
    const clean = gitEnv();
    execFileSync("git", ["init", "-q"], { cwd: decoy, env: clean });
    process.env.GIT_DIR = join(decoy, ".git");
    process.env.GIT_INDEX_FILE = join(decoy, ".git", "index");

    const dir = repoWith({ "ok.txt": "nothing to see\n" });
    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: dir,
      env: gitEnv(),
      encoding: "utf8",
    });

    const bare = spawnSync("git", ["config", "--get", "core.bare"], {
      cwd: decoy,
      env: clean,
      encoding: "utf8",
    }).stdout.trim();
    const staged = execFileSync("git", ["ls-files"], {
      cwd: decoy,
      env: clean,
      encoding: "utf8",
    });
    expect(bare).toBe("false");
    expect(staged).toBe("");
    expect(run.status).toBe(0);
  });
});
