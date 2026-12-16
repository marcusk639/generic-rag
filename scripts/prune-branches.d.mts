export interface WorktreeState {
  path: string;
  /** Null for a detached HEAD. */
  branch: string | null;
  /** Branch tip is an ancestor of <remote>/<base>. */
  merged: boolean;
  dirty: boolean;
  /** Ignored files that would be lost, already filtered by significantIgnored. */
  ignoredFiles?: string[];
}

export interface LocalBranchState {
  name: string;
  tip: string;
  merged: boolean;
  aheadOfUpstream: boolean;
}

export interface RemoteBranchState {
  /** Without the remote prefix, e.g. "fix/a". */
  name: string;
  tip: string;
  merged: boolean;
}

export interface CleanupInput {
  baseBranch: string;
  currentBranch: string;
  worktrees: WorktreeState[];
  localBranches: LocalBranchState[];
  remoteBranches: RemoteBranchState[];
  openPrHeads: string[];
  /** Base branches of open PRs (stacked PRs). */
  openPrBases: string[];
  /** Same-repo PRs closed without merging, with the commit they were for. */
  closedPrs: { name: string; headOid: string }[];
  /** Branches checked out in worktrees this run never removes. */
  pinnedCheckouts: { branch: string; path: string }[];
  /** Never deleted; a trailing "*" matches a prefix. */
  protectedBranches: string[];
  includeClosedPrs: boolean;
}

export interface CleanupPlan {
  worktrees: { remove: string[]; keep: { path: string; reason: string }[] };
  local: {
    delete: { name: string; force: boolean }[];
    keep: { name: string; reason: string }[];
  };
  remote: { delete: string[]; keep: { name: string; reason: string }[] };
}

export function planCleanup(input: CleanupInput): CleanupPlan;

export function significantIgnored(paths: string[]): string[];
