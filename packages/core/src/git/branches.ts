import { execFileSync } from "node:child_process";

export interface BranchInfo {
  name: string;
  headSha: string;
  lastCommitMessage: string;
  lastCommitAuthorEmail: string;
  lastCommitDate: string;
}

export function listBranches(barePath: string): BranchInfo[] {
  const out = execFileSync("git", [
    "-C",
    barePath,
    "for-each-ref",
    "--format=%(refname:short)|%(objectname)|%(committerdate:iso-strict)|%(authoremail:trim)|%(subject)",
    "refs/heads/",
  ]).toString();

  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, headSha, lastCommitDate, lastCommitAuthorEmail, ...rest] = line.split("|");
      return {
        name,
        headSha,
        lastCommitDate,
        lastCommitAuthorEmail,
        lastCommitMessage: rest.join("|"),
      };
    });
}

export function branchHeadSha(barePath: string, branch: string): string {
  return execFileSync("git", ["-C", barePath, "rev-parse", branch]).toString().trim();
}

/** `git branch <name> <startPoint>` in the bare repo. Unlike a push, this
 * runs no hooks, so no PR is opened for the new branch until someone
 * actually pushes a commit to it. */
export function createBranchAt(barePath: string, name: string, startPoint: string): void {
  try {
    execFileSync("git", ["check-ref-format", "--branch", name], { stdio: "pipe" });
  } catch {
    throw new Error(`"${name}" is not a valid branch name`);
  }
  if (branchExists(barePath, name)) throw new Error(`Branch "${name}" already exists`);
  execFileSync("git", ["-C", barePath, "branch", name, startPoint], { stdio: "pipe" });
}

export function branchExists(barePath: string, branch: string): boolean {
  try {
    branchHeadSha(barePath, branch);
    return true;
  } catch {
    return false;
  }
}

/** The newest commit two revisions share (`git merge-base a b`), or null. */
export function mergeBase(barePath: string, a: string, b: string): string | null {
  try {
    return execFileSync("git", ["-C", barePath, "merge-base", a, b]).toString().trim();
  } catch {
    return null; // unrelated histories, or one side isn't a real commit
  }
}

function ancestorCount(barePath: string, sha: string): number {
  try {
    return parseInt(execFileSync("git", ["-C", barePath, "rev-list", "--count", sha]).toString().trim(), 10);
  } catch {
    return 0;
  }
}

/**
 * Finds which existing branch a newly-pushed branch was created from, and
 * the commit it forked at, so its PR compares against that.
 *
 * For each other branch B, the fork point is `merge-base(pushedSha, B)`:
 * the newest commit the two share. The parent is the branch with the
 * newest (deepest) fork point, which also finds the right parent when the
 * new branch was made from an older commit of B (a copy that wasn't synced)
 * rather than its tip. Ties go to a branch whose tip is the fork point
 * itself, then to the default branch.
 *
 * Falls back to the default branch's head when nothing shares history —
 * including when `pushedSha` isn't a real object in this repo yet, which
 * happens in tests that fake pushes with synthetic shas.
 */
export function detectParentBranch(
  barePath: string,
  pushedBranch: string,
  pushedSha: string,
  defaultBranch: string
): { branch: string; sha: string } {
  let best: { branch: string; sha: string; depth: number; atTip: boolean } | null = null;
  for (const candidate of listBranches(barePath)) {
    if (candidate.name === pushedBranch || candidate.headSha === pushedSha) continue;
    const fork = mergeBase(barePath, pushedSha, candidate.headSha);
    if (!fork) continue;
    const depth = ancestorCount(barePath, fork);
    const atTip = fork === candidate.headSha;
    const better =
      !best ||
      depth > best.depth ||
      (depth === best.depth &&
        ((atTip && !best.atTip) || (atTip === best.atTip && candidate.name === defaultBranch)));
    if (better) best = { branch: candidate.name, sha: fork, depth, atTip };
  }
  return best ? { branch: best.branch, sha: best.sha } : { branch: defaultBranch, sha: branchHeadSha(barePath, defaultBranch) };
}
