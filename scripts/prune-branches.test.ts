import { describe, expect, it } from "vitest";
import { planCleanup, significantIgnored } from "./prune-branches.mjs";

const base = {
  baseBranch: "main",
  currentBranch: "main",
  worktrees: [],
  localBranches: [],
  remoteBranches: [],
  openPrHeads: [],
  closedPrs: [],
  pinnedCheckouts: [],
  openPrBases: [],
  protectedBranches: [],
  includeClosedPrs: false,
};

const local = (name: string, extra = {}) => ({
  name,
  tip: `tip-${name}`,
  merged: true,
  aheadOfUpstream: false,
  ...extra,
});

describe("planCleanup — worktrees", () => {
  it("removes a clean worktree whose branch is merged", () => {
    const plan = planCleanup({
      ...base,
      worktrees: [
        { path: "/w/a", branch: "fix/a", merged: true, dirty: false },
      ],
    });
    expect(plan.worktrees.remove).toEqual(["/w/a"]);
  });

  it("keeps dirty, unmerged and detached worktrees, with a reason", () => {
    const plan = planCleanup({
      ...base,
      worktrees: [
        { path: "/w/dirty", branch: "fix/d", merged: true, dirty: true },
        { path: "/w/open", branch: "fix/o", merged: false, dirty: false },
        { path: "/w/detached", branch: null, merged: false, dirty: false },
      ],
    });
    expect(plan.worktrees.remove).toEqual([]);
    expect(plan.worktrees.keep.map((k) => k.reason)).toEqual([
      "uncommitted changes",
      "branch not merged into main",
      "detached HEAD",
    ]);
  });
});

describe("planCleanup — local branches", () => {
  it("deletes merged branches with a safe delete", () => {
    const plan = planCleanup({ ...base, localBranches: [local("fix/a")] });
    expect(plan.local.delete).toEqual([{ name: "fix/a", force: false }]);
  });

  it("never deletes the base branch or the current branch", () => {
    const plan = planCleanup({
      ...base,
      currentBranch: "feat/here",
      localBranches: [local("main"), local("feat/here")],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.local.keep.map((k) => k.reason)).toEqual([
      "base branch",
      "current branch",
    ]);
  });

  it("keeps a branch checked out in a worktree that is being kept", () => {
    const plan = planCleanup({
      ...base,
      worktrees: [{ path: "/w/d", branch: "fix/d", merged: true, dirty: true }],
      localBranches: [local("fix/d")],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.local.keep[0]?.reason).toBe("checked out in /w/d");
  });

  it("deletes the branch of a worktree that is being removed", () => {
    const plan = planCleanup({
      ...base,
      worktrees: [
        { path: "/w/a", branch: "fix/a", merged: true, dirty: false },
      ],
      localBranches: [local("fix/a")],
    });
    expect(plan.local.delete).toEqual([{ name: "fix/a", force: false }]);
  });

  it("keeps a merged branch with commits not pushed to its upstream", () => {
    const plan = planCleanup({
      ...base,
      localBranches: [local("fix/a", { aheadOfUpstream: true })],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.local.keep[0]?.reason).toBe(
      "commits not pushed to its upstream",
    );
  });

  it("keeps an unmerged branch, even one with a closed PR, unless asked", () => {
    const plan = planCleanup({
      ...base,
      closedPrs: [{ name: "fix/closed", headOid: "tip-fix/closed" }],
      localBranches: [
        local("fix/open-work", { merged: false }),
        local("fix/closed", { merged: false }),
      ],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.local.keep.map((k) => k.reason)).toEqual([
      "not merged into main",
      "not merged into main; its PR is closed, so --include-closed-prs deletes it",
    ]);
  });

  it("force-deletes an unmerged closed-PR branch only with includeClosedPrs", () => {
    const plan = planCleanup({
      ...base,
      includeClosedPrs: true,
      closedPrs: [{ name: "fix/closed", headOid: "tip-fix/closed" }],
      localBranches: [local("fix/closed", { merged: false })],
    });
    expect(plan.local.delete).toEqual([{ name: "fix/closed", force: true }]);
  });

  it("keeps a branch whose PR is open, even if merged", () => {
    const plan = planCleanup({
      ...base,
      openPrHeads: ["fix/a"],
      localBranches: [local("fix/a")],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.local.keep[0]?.reason).toBe("has an open PR");
  });
});

describe("planCleanup — remote branches", () => {
  it("deletes merged remote branches and keeps the base and open-PR heads", () => {
    const plan = planCleanup({
      ...base,
      openPrHeads: ["fix/open"],
      remoteBranches: [
        { name: "main", tip: "t", merged: true },
        { name: "fix/done", tip: "t", merged: true },
        { name: "fix/open", tip: "t", merged: true },
        { name: "wip/stash", tip: "t", merged: false },
      ],
    });
    expect(plan.remote.delete).toEqual(["fix/done"]);
    expect(plan.remote.keep.map((k) => [k.name, k.reason])).toEqual([
      ["main", "base branch"],
      ["fix/open", "has an open PR"],
      ["wip/stash", "not merged into main"],
    ]);
  });

  it("deletes an unmerged closed-PR remote branch only with includeClosedPrs", () => {
    const input = {
      ...base,
      closedPrs: [{ name: "fix/closed", headOid: "r1" }],
      remoteBranches: [{ name: "fix/closed", tip: "r1", merged: false }],
    };
    expect(planCleanup(input).remote.delete).toEqual([]);
    expect(
      planCleanup({ ...input, includeClosedPrs: true }).remote.delete,
    ).toEqual(["fix/closed"]);
  });
});

describe("planCleanup — review cycle 1", () => {
  it("keeps a linked worktree on the base or current branch", () => {
    const plan = planCleanup({
      ...base,
      currentBranch: "feat/here",
      worktrees: [
        { path: "/w/main", branch: "main", merged: true, dirty: false },
        { path: "/w/here", branch: "feat/here", merged: true, dirty: false },
      ],
    });
    expect(plan.worktrees.remove).toEqual([]);
    expect(plan.worktrees.keep.map((k) => k.reason)).toEqual([
      "base branch",
      "current branch",
    ]);
  });

  it("keeps protected branches, matching exact names and trailing-* patterns", () => {
    const plan = planCleanup({
      ...base,
      protectedBranches: ["staging", "release/*"],
      worktrees: [
        { path: "/w/s", branch: "staging", merged: true, dirty: false },
      ],
      localBranches: [
        local("staging"),
        local("release/2026.10"),
        local("fix/a"),
      ],
      remoteBranches: [
        { name: "staging", tip: "t", merged: true },
        { name: "release/2026.10", tip: "t", merged: true },
        { name: "releases-old", tip: "t", merged: true },
      ],
    });
    expect(plan.worktrees.remove).toEqual([]);
    expect(plan.local.delete).toEqual([{ name: "fix/a", force: false }]);
    expect(plan.remote.delete).toEqual(["releases-old"]);
    expect(plan.remote.keep.map((k) => k.reason)).toEqual([
      "protected",
      "protected",
    ]);
  });

  it("keeps a merged branch that is the base of an open PR", () => {
    const plan = planCleanup({
      ...base,
      openPrBases: ["feat/stack-1"],
      worktrees: [
        { path: "/w/s1", branch: "feat/stack-1", merged: true, dirty: false },
      ],
      localBranches: [local("feat/stack-1")],
      remoteBranches: [{ name: "feat/stack-1", tip: "t", merged: true }],
    });
    expect(plan.worktrees.remove).toEqual([]);
    expect(plan.local.delete).toEqual([]);
    expect(plan.remote.delete).toEqual([]);
    expect(plan.remote.keep[0]?.reason).toBe("base of an open PR");
  });
});

describe("planCleanup — medium findings", () => {
  it("keeps a branch checked out in the main worktree when run from a linked one", () => {
    const plan = planCleanup({
      ...base,
      currentBranch: "feat/linked",
      pinnedCheckouts: [{ branch: "fix/in-main", path: "/repo" }],
      localBranches: [local("fix/in-main")],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.local.keep[0]?.reason).toBe("checked out in /repo");
  });

  it("keeps a worktree holding ignored files that cannot be regenerated", () => {
    const plan = planCleanup({
      ...base,
      worktrees: [
        {
          path: "/w/a",
          branch: "fix/a",
          merged: true,
          dirty: false,
          ignoredFiles: [".env.local", "data/local.db"],
        },
      ],
    });
    expect(plan.worktrees.remove).toEqual([]);
    expect(plan.worktrees.keep[0]?.reason).toBe(
      "ignored files would be lost: .env.local, data/local.db",
    );
  });

  it("does not delete an unmerged branch whose closed PR was for another commit", () => {
    const plan = planCleanup({
      ...base,
      includeClosedPrs: true,
      closedPrs: [{ name: "fix/reused", headOid: "old-commit" }],
      localBranches: [local("fix/reused", { merged: false })],
      remoteBranches: [
        { name: "fix/reused", tip: "new-commit", merged: false },
      ],
    });
    expect(plan.local.delete).toEqual([]);
    expect(plan.remote.delete).toEqual([]);
    expect(plan.local.keep[0]?.reason).toBe("not merged into main");
  });
});

describe("significantIgnored", () => {
  it("drops regenerable build and dependency output, keeps everything else", () => {
    expect(
      significantIgnored([
        "node_modules/",
        "packages/rag/dist/",
        "apps/web/.next/",
        ".turbo/",
        "coverage/",
        "packages/rag/tsconfig.tsbuildinfo",
        ".claude/sessions/",
        "packages/rag/.claude/sessions/",
        ".test-passed",
        ".env.local",
        "data/local.db",
      ]),
    ).toEqual([".env.local", "data/local.db"]);
  });
});
