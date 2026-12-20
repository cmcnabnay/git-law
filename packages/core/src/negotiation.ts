import { getDb } from "./db/client.js";
import {
  branchOriginsRepo,
  canWriteDefaultBranch,
  usersRepo,
  type PullRequest,
  type Repo,
  type User,
} from "./db/repositories.js";

/**
 * Who may do what in a contract negotiation.
 *
 * A repo has two sides. The repo's side is its owner and collaborators
 * (party A's team). Everyone else who pushes to it is the other side (party
 * B). Each branch belongs to the side of the account that created it on
 * the server:
 *
 * - Only that side may push to it (or delete it), or edit, commit and push
 *   it from the browser. The default branch always belongs to the repo's
 *   side. To answer the other side, branch off their branch.
 * - A pull request is decided by the side that didn't write it: party B's
 *   PRs by the owner and collaborators; the repo side's PRs by the party B
 *   they answer (whose branch the PR was branched off), or, when that can't
 *   be told, by anyone on the other side taking part in the repo.
 *
 * Branches and PRs from before creators were recorded count as the repo
 * side's, and their PRs are decided by the repo side, as they were before.
 */

export const branchCreatorsRepo = {
  get(repoId: string, branch: string): string | undefined {
    const row = getDb()
      .prepare(`SELECT user_id FROM branch_creators WHERE repo_id = ? AND branch = ?`)
      .get(repoId, branch) as { user_id: string } | undefined;
    return row?.user_id;
  },
  /** A branch deleted and made again belongs to whoever made it again. */
  set(repoId: string, branch: string, userId: string): void {
    getDb()
      .prepare(
        `INSERT INTO branch_creators (repo_id, branch, user_id) VALUES (?, ?, ?)
         ON CONFLICT(repo_id, branch) DO UPDATE SET user_id = excluded.user_id, created_at = datetime('now')`
      )
      .run(repoId, branch, userId);
  },
  delete(repoId: string, branch: string): void {
    getDb().prepare(`DELETE FROM branch_creators WHERE repo_id = ? AND branch = ?`).run(repoId, branch);
  },
  /** Everyone who has created a branch in the repo. */
  creators(repoId: string): string[] {
    return (
      getDb().prepare(`SELECT DISTINCT user_id FROM branch_creators WHERE repo_id = ?`).all(repoId) as {
        user_id: string;
      }[]
    ).map((r) => r.user_id);
  },
};

/** On the repo's side: its owner or a collaborator. */
export function isRepoSide(repo: Repo, userId: string | null | undefined): boolean {
  if (!userId) return false;
  return canWriteDefaultBranch(usersRepo.get(userId), repo);
}

/** Same person, or both on the repo's side. */
export function sameSide(repo: Repo, a: string, b: string): boolean {
  return a === b || (isRepoSide(repo, a) && isRepoSide(repo, b));
}

/** Who a branch belongs to: its recorded creator; the owner for the default
 * branch; null when unknown (a branch from before creators were recorded). */
export function branchCreator(repo: Repo, branch: string): string | null {
  if (branch === repo.default_branch) return repo.owner_id;
  return branchCreatorsRepo.get(repo.id, branch) ?? null;
}

export interface BranchAccess {
  canEdit: boolean;
  /** The creator, for showing who a locked branch belongs to. */
  createdBy: User | null;
  /** Why the branch is locked, when it is. */
  reason: string | null;
}

/** Whether `user` may push to (and edit, commit on) an existing branch. A
 * branch that doesn't exist on the server yet is always theirs to make. */
export function branchAccess(user: User | undefined, repo: Repo, branch: string): BranchAccess {
  const creatorId = branchCreator(repo, branch);
  const createdBy = creatorId ? usersRepo.get(creatorId) ?? null : null;
  if (!user) return { canEdit: false, createdBy, reason: "Sign in to make changes." };
  const mine = creatorId ? sameSide(repo, user.id, creatorId) : isRepoSide(repo, user.id);
  if (mine) return { canEdit: true, createdBy, reason: null };
  const who = createdBy ? `${createdBy.display_name} (${createdBy.username})` : "the repo's owner and collaborators";
  return {
    canEdit: false,
    createdBy,
    reason:
      branch === repo.default_branch
        ? `Only the repo's owner and collaborators can change ${branch}. Make your own branch from it: pushing it opens a pull request.`
        : `${branch} belongs to the other side of this negotiation: it was created by ${who}. Make your own branch from it to answer it; pushing that opens a pull request.`,
  };
}

/** The account a PR is by: recorded when its branch was pushed, else its
 * branch's creator; null for PRs from before either was recorded. */
export function prAuthorId(repo: Repo, pr: PullRequest): string | null {
  return pr.author_id ?? branchCreatorsRepo.get(repo.id, pr.branch) ?? null;
}

/** The other-side account a repo-side PR answers: whoever created the branch
 * it was branched off, or wrote the PR it revises. */
function answeredParty(repo: Repo, pr: PullRequest): string | null {
  const candidates: (string | null)[] = [];
  if (pr.base_branch && pr.base_branch !== repo.default_branch) {
    candidates.push(branchCreatorsRepo.get(repo.id, pr.base_branch) ?? null);
  }
  const origin = branchOriginsRepo.sourcePr(repo.id, pr.branch);
  if (origin) candidates.push(prAuthorId(repo, origin));
  return candidates.find((id) => id && !isRepoSide(repo, id)) ?? null;
}

export interface ReviewAccess {
  canReview: boolean;
  /** Who decides this PR, in words. */
  reviewers: string;
  /** Why `user` can't, when they can't. */
  reason: string | null;
}

function describe(userId: string): string {
  const u = usersRepo.get(userId);
  return u ? `${u.display_name} (${u.username})` : "the other side";
}

/** Whether `user` may approve (merge) or reject `pr`. */
export function reviewAccess(user: User | undefined, repo: Repo, pr: PullRequest): ReviewAccess {
  const authorId = prAuthorId(repo, pr);
  const repoSide = "the repo's owner and collaborators";

  // Unknown author (an older PR): decided by the repo's side, as before.
  if (!authorId || !isRepoSide(repo, authorId)) {
    const reviewers = repoSide;
    if (!user) return { canReview: false, reviewers, reason: "Sign in to review." };
    if (authorId && user.id === authorId)
      return { canReview: false, reviewers, reason: `You submitted this, so ${repoSide} decide it.` };
    return isRepoSide(repo, user.id)
      ? { canReview: true, reviewers, reason: null }
      : { canReview: false, reviewers, reason: `Only ${repoSide} can accept or reject this.` };
  }

  // A repo-side PR: decided by the other side.
  const party = answeredParty(repo, pr);
  const reviewers = party ? describe(party) : "the other side of the negotiation";
  if (!user) return { canReview: false, reviewers, reason: "Sign in to review." };
  if (isRepoSide(repo, user.id)) {
    return {
      canReview: false,
      reviewers,
      reason: `Your side wrote this, so ${reviewers} ${party ? "decides" : "decide"} it.`,
    };
  }
  if (party) {
    return user.id === party
      ? { canReview: true, reviewers, reason: null }
      : { canReview: false, reviewers, reason: `Only ${reviewers} can accept or reject this.` };
  }
  // No particular party to answer: anyone on the other side who has taken
  // part (created a branch here) may.
  const takingPart = branchCreatorsRepo.creators(repo.id).includes(user.id);
  return takingPart
    ? { canReview: true, reviewers, reason: null }
    : { canReview: false, reviewers, reason: "Only the other side of this negotiation can accept or reject this." };
}
