#!/usr/bin/env node
// Prune merged git worktrees and branches, locally and on the remote.
//
//   node scripts/prune-branches.mjs                 # dry run: print the plan
//   node scripts/prune-branches.mjs --apply         # carry it out
//   node scripts/prune-branches.mjs --apply --include-closed-prs
//
// Options:
//   --apply               delete; without it nothing is changed
//   --include-closed-prs  also delete UNMERGED branches whose PR was closed
//                         (local ones need `git branch -D`)
//   --local-only          leave remote branches alone
//   --no-fetch            skip `git fetch --prune` first
//   --base <branch>       base branch (default: main)
//   --remote <name>       remote (default: origin)
//   --protect <name>      never delete this branch; repeatable, and a trailing
//                         * matches a prefix (e.g. --protect "hotfix/*")
//
// Always kept: the base branch, the current branch, protected branches (the
// remote's default branch, develop, staging, production, release/*, and any
// --protect), branches with an open PR or that are the base of one, branches
// checked out in a kept worktree, dirty/unmerged/detached worktrees, branches
// with commits not pushed to their upstream, and unmerged branches. A worktree
// is also kept if it holds ignored files that cannot be rebuilt (.env.local, a
// local database); dependency and build output does not count.
// "Merged" means the branch tip is an ancestor of <remote>/<base>. Without the
// `gh` CLI open PRs are unknown, so every remote branch is kept.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Pure decision step: given repository state, decide what to remove and why
 * everything else is kept. No I/O, so every rule is unit-tested.
 */
export function planCleanup(input) {
  const {
    baseBranch,
    currentBranch,
    worktrees,
    localBranches,
    remoteBranches,
    openPrHeads,
    openPrBases,
    closedPrs,
    pinnedCheckouts,
    protectedBranches,
    includeClosedPrs,
  } = input;
  const openPrs = new Set(openPrHeads);
  const prBases = new Set(openPrBases);
  /** name -> head commits of same-repo PRs closed without merging. */
  const closedHeads = new Map();
  for (const pr of closedPrs) {
    closedHeads.set(pr.name, [...(closedHeads.get(pr.name) ?? []), pr.headOid]);
  }
  /** A closed PR counts only if it was for exactly this branch tip. */
  const closedPrFor = (b) => closedHeads.get(b.name)?.includes(b.tip) ?? false;
  const isProtected = (name) =>
    protectedBranches.some((p) =>
      p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p,
    );

  /** Why a branch must survive regardless of merge state, or null. */
  const protectionReason = (name, { remote = false } = {}) => {
    if (name === baseBranch) return "base branch";
    if (!remote && name === currentBranch) return "current branch";
    if (isProtected(name)) return "protected";
    if (openPrs.has(name)) return "has an open PR";
    if (prBases.has(name)) return "base of an open PR";
    return null;
  };

  const worktreePlan = { remove: [], keep: [] };
  const keptCheckouts = new Map(pinnedCheckouts.map((c) => [c.branch, c.path]));
  for (const wt of worktrees) {
    const reason = !wt.branch
      ? "detached HEAD"
      : (protectionReason(wt.branch) ??
        (wt.dirty
          ? "uncommitted changes"
          : !wt.merged
            ? `branch not merged into ${baseBranch}`
            : wt.ignoredFiles?.length
              ? `ignored files would be lost: ${wt.ignoredFiles.join(", ")}`
              : null));
    if (reason) {
      worktreePlan.keep.push({ path: wt.path, reason });
      if (wt.branch) keptCheckouts.set(wt.branch, wt.path);
    } else {
      worktreePlan.remove.push(wt.path);
    }
  }

  const unmergedReason = (b) =>
    closedPrFor(b)
      ? `not merged into ${baseBranch}; its PR is closed, so --include-closed-prs deletes it`
      : `not merged into ${baseBranch}`;

  const localPlan = { delete: [], keep: [] };
  for (const b of localBranches) {
    const keep = (reason) => localPlan.keep.push({ name: b.name, reason });
    const protectedBy = protectionReason(b.name);
    if (protectedBy) keep(protectedBy);
    else if (keptCheckouts.has(b.name))
      keep(`checked out in ${keptCheckouts.get(b.name)}`);
    else if (b.merged && b.aheadOfUpstream)
      keep("commits not pushed to its upstream");
    else if (b.merged) localPlan.delete.push({ name: b.name, force: false });
    else if (includeClosedPrs && closedPrFor(b))
      localPlan.delete.push({ name: b.name, force: true });
    else keep(unmergedReason(b));
  }

  const remotePlan = { delete: [], keep: [] };
  for (const b of remoteBranches) {
    const keep = (reason) => remotePlan.keep.push({ name: b.name, reason });
    const protectedBy = protectionReason(b.name, { remote: true });
    if (protectedBy) keep(protectedBy);
    else if (b.merged) remotePlan.delete.push(b.name);
    else if (includeClosedPrs && closedPrFor(b)) remotePlan.delete.push(b.name);
    else keep(unmergedReason(b));
  }

  return { worktrees: worktreePlan, local: localPlan, remote: remotePlan };
}

/**
 * Ignored paths (from `git status --ignored`) that `git worktree remove`
 * would destroy and that cannot be rebuilt: dependency and build output is
 * dropped, everything else (.env files, local databases, notes) is kept.
 */
const REGENERABLE = [
  /(^|\/)node_modules\/?$/,
  /(^|\/)(dist|build|coverage|\.next|\.turbo)\/?$/,
  /\.tsbuildinfo$/,
  /(^|\/)\.claude\/sessions\/?$/,
  /^\.test-passed$/,
];

export function significantIgnored(paths) {
  return paths.filter((p) => !REGENERABLE.some((re) => re.test(p)));
}

// ---------------------------------------------------------------- CLI ----

function parseArgs(argv) {
  const opts = {
    apply: false,
    includeClosedPrs: false,
    localOnly: false,
    fetch: true,
    base: "main",
    remote: "origin",
    protect: [],
  };
  const value = (i, flag) => {
    const v = argv[i];
    if (v === undefined || v.startsWith("-")) {
      throw new Error(`${flag} needs a value`);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--include-closed-prs") opts.includeClosedPrs = true;
    else if (a === "--local-only") opts.localOnly = true;
    else if (a === "--no-fetch") opts.fetch = false;
    else if (a === "--base") opts.base = value(++i, a);
    else if (a === "--remote") opts.remote = value(++i, a);
    else if (a === "--protect") opts.protect.push(value(++i, a));
    else throw new Error(`unknown option: ${a}`);
  }
  return opts;
}

// With stdio "ignore" execFileSync returns null, not a string.
const git = (args, opts = {}) =>
  (execFileSync("git", args, { encoding: "utf8", ...opts }) ?? "").trim();

const tryGit = (args, opts) => {
  try {
    git(args, opts);
    return true;
  } catch {
    return false;
  }
};

const lines = (text) => text.split("\n").filter(Boolean);

function readWorktrees(baseRef) {
  const root = realpathSync(git(["rev-parse", "--show-toplevel"]));
  const entries = [];
  let cur = null;
  for (const line of git(["worktree", "list", "--porcelain"]).split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null, prunable: false };
      entries.push(cur);
    } else if (line.startsWith("branch ") && cur)
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line.startsWith("prunable") && cur) cur.prunable = true;
  }
  // Worktrees never removed here (the main one, and the one running this) still
  // pin their checked-out branch.
  const isRemovable = (e, i) =>
    i > 0 && !e.prunable && realpathSync(e.path) !== root;
  // A prunable (missing-directory) entry still holds its branch: git refuses
  // to delete it until `git worktree prune`, which this script never runs.
  const pinned = entries
    .filter((e, i) => !isRemovable(e, i) && e.branch)
    .map((e) => ({
      branch: e.branch,
      path: e.prunable
        ? `${e.path} (missing; git worktree prune frees it)`
        : e.path,
    }));
  const linked = entries.filter(isRemovable).map((e) => ({
    path: e.path,
    branch: e.branch,
    merged:
      e.branch !== null &&
      tryGit(["merge-base", "--is-ancestor", e.branch, baseRef]),
    dirty: git(["-C", e.path, "status", "--porcelain"]) !== "",
    ignoredFiles: significantIgnored(
      lines(git(["-C", e.path, "status", "--porcelain", "--ignored=matching"]))
        .filter((l) => l.startsWith("!! "))
        .map((l) => l.slice(3)),
    ),
  }));
  return { linked, pinned };
}

function readLocalBranches(baseRef) {
  return lines(
    git([
      "for-each-ref",
      "refs/heads",
      "--format=%(refname:lstrip=2)\t%(objectname)\t%(upstream:track)",
    ]),
  ).map((line) => {
    const [name, tip, track = ""] = line.split("\t");
    return {
      name,
      tip,
      merged: tryGit(["merge-base", "--is-ancestor", name, baseRef]),
      aheadOfUpstream: /ahead/.test(track),
    };
  });
}

function readRemoteBranches(remote, baseRef) {
  const merged = new Set(
    lines(
      git([
        "branch",
        "-r",
        "--merged",
        baseRef,
        "--format=%(refname:lstrip=2)",
      ]),
    ),
  );
  const prefix = `${remote}/`;
  return lines(
    git([
      "for-each-ref",
      `refs/remotes/${remote}`,
      "--format=%(refname:lstrip=2)\t%(objectname)",
    ]),
  )
    .map((line) => line.split("\t"))
    .filter(([r]) => r.startsWith(prefix) && r !== `${remote}/HEAD`)
    .map(([r, tip]) => ({
      name: r.slice(prefix.length),
      tip,
      merged: merged.has(r),
    }));
}

/**
 * Open PR heads and bases, and closed-unmerged PR heads, or null without a
 * usable `gh`. A base matters for stacked PRs: deleting it closes or
 * retargets the PR built on it.
 */
function readPrHeads() {
  const gh = (state) =>
    JSON.parse(
      execFileSync(
        "gh",
        [
          "pr",
          "list",
          "--state",
          state,
          "--limit",
          "1000",
          "--json",
          "headRefName,baseRefName,headRefOid,isCrossRepository,mergedAt",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ),
    );
  try {
    const open = gh("open");
    return {
      open: open.map((p) => p.headRefName),
      openBases: open.map((p) => p.baseRefName),
      // Fork PRs are excluded: an outsider's closed PR must never mark a
      // same-named branch here for deletion.
      closed: gh("closed")
        .filter((p) => !p.mergedAt && !p.isCrossRepository)
        .map((p) => ({ name: p.headRefName, headOid: p.headRefOid })),
    };
  } catch {
    return null;
  }
}

function printPlan(plan, opts, prsKnown) {
  const section = (title, removed, kept) => {
    console.log(`\n${title}`);
    for (const r of removed) console.log(`  - ${r}`);
    for (const k of kept) console.log(`  = ${k.label}  (${k.reason})`);
    if (removed.length === 0 && kept.length === 0) console.log("  (none)");
  };
  section(
    "Worktrees",
    plan.worktrees.remove,
    plan.worktrees.keep.map((k) => ({ label: k.path, reason: k.reason })),
  );
  section(
    "Local branches",
    plan.local.delete.map((d) => (d.force ? `${d.name}  [force]` : d.name)),
    plan.local.keep.map((k) => ({ label: k.name, reason: k.reason })),
  );
  if (opts.localOnly)
    console.log("\nRemote branches\n  (skipped: --local-only)");
  else if (!prsKnown)
    console.log(
      "\nRemote branches\n  (all kept: `gh` is unavailable, so open PRs are unknown)",
    );
  else
    section(
      `Remote branches (${opts.remote})`,
      plan.remote.delete,
      plan.remote.keep.map((k) => ({ label: k.name, reason: k.reason })),
    );
  console.log(
    `\n- = ${opts.apply ? "removing" : "would remove"}   = = kept` +
      (opts.apply ? "" : "\nDry run. Re-run with --apply to delete."),
  );
}

/** remoteTips: branch name -> the commit the plan saw on the remote. */
function applyPlan(plan, opts, remoteTips) {
  const failures = [];
  for (const path of plan.worktrees.remove) {
    if (!tryGit(["worktree", "remove", path]))
      failures.push(`worktree ${path}`);
  }
  for (const { name, force } of plan.local.delete) {
    if (!tryGit(["branch", force ? "-D" : "-d", "--", name]))
      failures.push(`local branch ${name}`);
  }
  // Batched, each ref its own argv entry (never shell-split). Full
  // refs/heads/ names cannot be mistaken for tags or options, and each delete
  // is leased to the commit the plan saw: a branch someone pushed to since
  // the fetch is rejected instead of deleted.
  for (let i = 0; i < plan.remote.delete.length; i += 50) {
    const batch = plan.remote.delete.slice(i, i + 50);
    const args = [
      "push",
      opts.remote,
      ...batch.map(
        (n) => `--force-with-lease=refs/heads/${n}:${remoteTips.get(n)}`,
      ),
      "--delete",
      "--",
      ...batch.map((n) => `refs/heads/${n}`),
    ];
    if (!tryGit(args, { stdio: "ignore" })) {
      // Leases are per ref, so part of a batch may have gone through.
      const survivors = new Set(
        lines(
          git([
            "ls-remote",
            "--heads",
            opts.remote,
            ...batch.map((n) => `refs/heads/${n}`),
          ]),
        ).map((l) => l.split("\t")[1]?.replace(/^refs\/heads\//, "")),
      );
      for (const n of batch) {
        if (survivors.has(n))
          failures.push(`remote branch ${n} (changed since the fetch?)`);
      }
    }
  }
  if (failures.length) {
    console.error(`\nNot removed (left in place):\n  ${failures.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log("\nDone.");
  }
}

/** Long-lived branches that trail main and so look "merged". */
const DEFAULT_PROTECTED = ["develop", "staging", "production", "release/*"];

/** The remote's default branch (target of <remote>/HEAD), if known. */
function remoteDefaultBranch(remote) {
  try {
    const ref = git([
      "symbolic-ref",
      "--quiet",
      "--short",
      `refs/remotes/${remote}/HEAD`,
    ]);
    return ref.startsWith(`${remote}/`) ? ref.slice(remote.length + 1) : null;
  } catch {
    return null;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.fetch) git(["fetch", "--prune", opts.remote], { stdio: "ignore" });
  const baseRef = `${opts.remote}/${opts.base}`;
  const prs = opts.localOnly
    ? { open: [], openBases: [], closed: [] }
    : readPrHeads();
  const prsKnown = prs !== null;
  const defaultBranch = remoteDefaultBranch(opts.remote);
  const worktrees = readWorktrees(baseRef);
  const remoteBranches =
    opts.localOnly || !prsKnown ? [] : readRemoteBranches(opts.remote, baseRef);
  const plan = planCleanup({
    baseBranch: opts.base,
    currentBranch: git(["branch", "--show-current"]),
    worktrees: worktrees.linked,
    pinnedCheckouts: worktrees.pinned,
    localBranches: readLocalBranches(baseRef),
    remoteBranches,
    openPrHeads: prs?.open ?? [],
    openPrBases: prs?.openBases ?? [],
    closedPrs: prs?.closed ?? [],
    protectedBranches: [
      ...DEFAULT_PROTECTED,
      ...(defaultBranch ? [defaultBranch] : []),
      ...opts.protect,
    ],
    includeClosedPrs: opts.includeClosedPrs,
  });
  printPlan(plan, opts, prsKnown);
  if (opts.apply) {
    applyPlan(plan, opts, new Map(remoteBranches.map((b) => [b.name, b.tip])));
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    main();
  } catch (err) {
    console.error(
      `prune-branches: ${err instanceof Error ? err.message : err}`,
    );
    console.error(
      "Usage: see the header comment in scripts/prune-branches.mjs",
    );
    process.exitCode = 2;
  }
}
