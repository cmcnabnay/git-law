import { reposRepo, usersRepo, prRepo, eventsRepo, branchOriginsRepo, type PullRequest, type User } from "../db/repositories.js";
import { commitAuthorEmail } from "../git/bareRepo.js";
import { detectParentBranch, createBranchAt, listBranches } from "../git/branches.js";
import { mergeBranchIntoMain } from "../git/merge.js";
import { commitFilesOnNewBranch, type FileContent } from "../git/commitFiles.js";
import { ensureDefaultBranch } from "../repoService.js";
import { branchCreatorsRepo } from "../negotiation.js";

// Git signals "this ref was deleted" in a push update by sending the
// all-zero object id as the new sha, instead of a real commit sha.
const ZERO_SHA_PATTERN = /^0+$/;

/**
 * Called from the post-receive hook (via the hook-notify route) whenever a
 * branch is pushed (or deleted). Pushes to the default branch are a no-op
 * for PR logic. A push to a branch with no existing open-ended PR creates
 * one; a push to a branch with an existing open PR just adds a `pushed`
 * event and bumps head_sha; a push to a branch whose most recent PR was
 * `rejected` flips it back to `open` instead of creating a duplicate row.
 * Deleting a branch that has an open or rejected PR closes it (mirroring
 * GitHub: the PR is closed, not silently corrupted or deleted outright) —
 * this must be handled explicitly, since blindly writing the all-zero sha
 * into head_sha would leave the PR pointing at a commit that doesn't exist,
 * breaking any later attempt to diff it.
 */
export function createOrUpdatePr(
  repoId: string,
  branch: string,
  newSha: string,
  push: { pusherId?: string | null; oldSha?: string } = {}
): PullRequest | null {
  let repo = reposRepo.get(repoId);
  if (!repo) throw new Error(`Unknown repo: ${repoId}`);

  // Record who made the branch (see negotiation.ts): the account whose push
  // created it. A deleted branch forgets its creator.
  if (ZERO_SHA_PATTERN.test(newSha)) branchCreatorsRepo.delete(repoId, branch);
  else if (push.pusherId && push.oldSha !== undefined && ZERO_SHA_PATTERN.test(push.oldSha)) {
    branchCreatorsRepo.set(repoId, branch, push.pusherId);
  }

  if (branch === repo.default_branch) return null;

  const existing = prRepo.findAnyByBranch(repoId, branch);

  if (ZERO_SHA_PATTERN.test(newSha)) {
    if (existing && (existing.status === "open" || existing.status === "rejected")) {
      prRepo.setStatus(existing.id, "closed");
      prRepo.setTurn(existing.id, null);
      eventsRepo.insert({ prId: existing.id, type: "closed", actorEmail: null });
      return prRepo.get(existing.id)!;
    }
    return null; // branch deleted with no open/rejected PR on it — nothing to do
  }

  // First push of a branch other than the configured default (e.g. `master`
  // into a repo expecting `main`): that branch becomes the default rather
  // than a PR against a branch that doesn't exist.
  repo = ensureDefaultBranch(repo, branch);
  if (branch === repo.default_branch) return null;

  const authorEmail = commitAuthorEmail(repo.bare_path, newSha);

  if (existing && (existing.status === "open" || existing.status === "rejected")) {
    prRepo.updateHeadSha(existing.id, newSha);
    if (existing.status === "rejected") {
      prRepo.setStatus(existing.id, "open");
    }
    eventsRepo.insert({ prId: existing.id, type: "pushed", actorEmail: authorEmail, sha: newSha });
    return prRepo.get(existing.id)!;
  }

  const parent = detectParentBranch(repo.bare_path, branch, newSha, repo.default_branch);
  const pr = prRepo.create({
    repoId,
    branch,
    targetBranch: repo.default_branch,
    headSha: newSha,
    baseSha: parent.sha,
    baseBranch: parent.branch,
    authorEmail,
    authorId: branchCreatorsRepo.get(repoId, branch) ?? push.pusherId ?? null,
    turnEmail: null,
  });
  eventsRepo.insert({ prId: pr.id, type: "created", actorEmail: authorEmail, sha: newSha });
  return pr;
}

export async function approvePr(prId: string, actorEmail: string | null): Promise<PullRequest> {
  const pr = prRepo.get(prId);
  if (!pr) throw new Error(`Unknown pull request: ${prId}`);
  const repo = reposRepo.get(pr.repo_id);
  if (!repo) throw new Error(`Unknown repo: ${pr.repo_id}`);

  const approver = actorEmail ? usersRepo.findByUsername(actorEmail) : undefined;

  // Let a merge failure propagate — the PR stays `open` and the caller
  // (the API route) is responsible for surfacing the error, not swallowing it.
  const { mergeCommitSha } = await mergeBranchIntoMain(
    repo.bare_path,
    pr.branch,
    pr.target_branch,
    approver ? { name: approver.display_name, email: `${approver.username}@git-law.local` } : undefined
  );

  prRepo.setStatus(pr.id, "merged");
  prRepo.setTurn(pr.id, null);
  eventsRepo.insert({ prId: pr.id, type: "approved", actorEmail });
  eventsRepo.insert({ prId: pr.id, type: "merged", actorEmail, sha: mergeCommitSha });
  return prRepo.get(pr.id)!;
}

export function rejectPr(prId: string, actorEmail: string | null, comment: string | null): PullRequest {
  const pr = prRepo.get(prId);
  if (!pr) throw new Error(`Unknown pull request: ${prId}`);
  prRepo.setStatus(pr.id, "rejected");
  prRepo.setTurn(pr.id, pr.author_email);
  eventsRepo.insert({ prId: pr.id, type: "rejected", actorEmail, comment });
  return prRepo.get(pr.id)!;
}

/** Creates `newBranch` at the PR branch's current head, so the rejected
 * draft can be revised on a fresh branch, and records the PR it came from
 * (see branchOriginsRepo) so the Local tab can show that PR's redline. */
export function createRevisionBranch(
  prId: string,
  newBranch: string,
  creatorId?: string
): { branch: string; sourcePr: PullRequest } {
  const pr = prRepo.get(prId);
  if (!pr) throw new Error(`Unknown pull request: ${prId}`);
  const repo = reposRepo.get(pr.repo_id);
  if (!repo) throw new Error(`Unknown repo: ${pr.repo_id}`);
  createBranchAt(repo.bare_path, newBranch, pr.head_sha);
  branchOriginsRepo.set(repo.id, newBranch, pr.id);
  if (creatorId) branchCreatorsRepo.set(repo.id, newBranch, creatorId);
  return { branch: newBranch, sourcePr: pr };
}

// Usernames can't contain "_", so this can't be part of one.
const SIGN_BRANCH = /^[^_]+_sign(?:_\d+)?$/;

/** The branch `username`'s next signature goes on: <username>_sign, or
 * <username>_sign_2 and so on when they've signed in this repo before. */
export function nextSignBranch(barePath: string, username: string): string {
  const taken = new Set(listBranches(barePath).map((b) => b.name));
  const base = `${username}_sign`;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
  return name;
}

/** The pull request holding a signature of `pr`, if it's been signed: open
 * or merged (one that was rejected or closed doesn't count). */
export function signaturePr(pr: PullRequest): PullRequest | null {
  return (
    prRepo
      .listForRepo(pr.repo_id)
      .find(
        (p) =>
          (p.status === "open" || p.status === "merged") &&
          SIGN_BRANCH.test(p.branch) &&
          branchOriginsRepo.sourcePr(pr.repo_id, p.branch)?.id === pr.id
      ) ?? null
  );
}

/**
 * Signs `prId`: commits `files` (its documents with the signature typed in)
 * on a new branch of the signer's, on top of the PR's head, and opens that
 * branch's pull request, just as if the signer had branched, committed and
 * pushed. The other party decides it, and can sign it in turn; merging the
 * last signature brings the agreed text and every signature with it.
 */
export function signPr(prId: string, signer: User, files: FileContent[]): PullRequest {
  const pr = prRepo.get(prId);
  if (!pr) throw new Error(`Unknown pull request: ${prId}`);
  const repo = reposRepo.get(pr.repo_id);
  if (!repo) throw new Error(`Unknown repo: ${pr.repo_id}`);

  const branch = nextSignBranch(repo.bare_path, signer.username);
  const sha = commitFilesOnNewBranch(repo.bare_path, branch, pr.head_sha, files, `Signed by ${signer.display_name}`, {
    name: signer.display_name,
    email: `${signer.username}@git-law.local`,
  });
  branchOriginsRepo.set(repo.id, branch, pr.id);
  const signature = createOrUpdatePr(repo.id, branch, sha, { pusherId: signer.id, oldSha: "0".repeat(40) })!;
  eventsRepo.insert({ prId: pr.id, type: "signed", actorEmail: signer.username, sha, comment: branch });
  return signature;
}

export function addComment(prId: string, actorEmail: string | null, comment: string): PullRequest {
  const pr = prRepo.get(prId);
  if (!pr) throw new Error(`Unknown pull request: ${prId}`);
  eventsRepo.insert({ prId: pr.id, type: "comment", actorEmail, comment });
  return pr;
}
