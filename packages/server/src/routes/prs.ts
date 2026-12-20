import { Router } from "express";
import {
  reposRepo,
  prRepo,
  eventsRepo,
  approvePr,
  rejectPr,
  addComment,
  branchOriginsRepo,
  computePrDiff,
  reviewAccess,
  partyOf,
  pushBlockedReason,
  branchCreateBlockedReason,
  prAuthorId,
  usersRepo,
  type PullRequest,
  type Repo,
  branchExists,
  branchHeadSha,
  mergeBase,
  type FileDiff,
} from "@gitlaw/core";
import { asyncHandler } from "../asyncHandler.js";
import { requireOwner, requireUser } from "../auth.js";

export const prsRouter = Router({ mergeParams: true });

interface RepoParams {
  repoId: string;
}
interface PrParams extends RepoParams {
  prId: string;
}

/** The signed-in account, if it may accept or reject `pr`: the side that
 * didn't write it (see negotiation.ts). Sends 401/403 otherwise. */
/** A party to the negotiation (see negotiation.ts): nobody else may take
 * part, though anyone may read. */
function requireParty(req: import("express").Request<any>, res: import("express").Response, repo: Repo) {
  const user = requireUser(req, res);
  if (!user) return null;
  if (!partyOf(repo, user.id)) {
    res.status(403).json({ error: "Only the parties to this negotiation can do that." });
    return null;
  }
  return user;
}

function requireReviewer(req: import("express").Request<any>, res: import("express").Response, repo: Repo, pr: PullRequest) {
  const user = requireUser(req, res);
  if (!user) return null;
  const review = reviewAccess(user, repo, pr);
  if (!review.canReview) {
    res.status(403).json({ error: review.reason ?? "You can't review this pull request." });
    return null;
  }
  return user;
}

// Git's "this ref doesn't exist" sentinel (all-zero object id) can end up
// stored on an already-corrupted row from before this validation existed —
// never hand that to a git command, it isn't a real commit.
const VALID_SHA = /^[0-9a-f]{7,64}$/i;
function isRealCommit(sha: string): boolean {
  return VALID_SHA.test(sha) && !/^0+$/.test(sha);
}

/** Who wrote the PR, and who decides it (see negotiation.ts). */
function prSides(req: import("express").Request<any>, repo: Repo, pr: PullRequest) {
  const authorId = prAuthorId(repo, pr);
  const author = authorId ? usersRepo.get(authorId) : undefined;
  const review = reviewAccess(req.user, repo, pr);
  return {
    author: author ? { username: author.username, display_name: author.display_name } : null,
    canReview: review.canReview,
    reviewers: review.reviewers,
    reviewNote: review.reason,
  };
}

prsRouter.get<RepoParams>("/", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const status = req.query.status as "open" | "rejected" | "merged" | "closed" | undefined;
  res.json(prRepo.listForRepo(repo.id, status).map((pr) => ({ ...pr, ...prSides(req, repo, pr) })));
});

prsRouter.get<PrParams>(
  "/:prId",
  asyncHandler(async (req, res) => {
    const repo = reposRepo.get(req.params.repoId);
    if (!repo) return res.status(404).json({ error: "repo not found" });
    const pr = prRepo.get(req.params.prId);
    if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });

    // By default the redline shows what this PR itself changes: its head
    // against the version of the base branch it was made from (the merge
    // base, like GitHub's PR diff). Comparing with the branch's *current*
    // head instead would count everything merged since (other PRs) as this
    // PR undoing it. A merged PR is compared with the base branch as it
    // stood when it was merged (the merge commit's first parent), so it
    // keeps showing the same changes after more PRs land.
    // ?compareTo=<branch> picks another branch to compare with directly,
    // as it is now. Nothing here changes what the PR merges into.
    const picked = req.query.compareTo as string | undefined;
    const defaultBranch = pr.base_branch ?? pr.target_branch;
    let compareBranch = picked ?? defaultBranch;
    let baseSha = pr.base_sha;
    let compareAsOf: "now" | "branched" | "merged" | "created" = "created";
    if (picked && branchExists(repo.bare_path, picked)) {
      baseSha = branchHeadSha(repo.bare_path, picked);
      compareAsOf = "now";
    } else {
      compareBranch = picked && !branchExists(repo.bare_path, picked) ? defaultBranch : compareBranch;
      const mergedSha = pr.status === "merged"
        ? [...eventsRepo.listForPr(pr.id)].reverse().find((e) => e.type === "merged" && e.sha)?.sha
        : undefined;
      const baseTip = mergedSha
        ? `${mergedSha}^1`
        : branchExists(repo.bare_path, compareBranch)
          ? branchHeadSha(repo.bare_path, compareBranch)
          : null;
      const shared = baseTip && isRealCommit(pr.head_sha) ? mergeBase(repo.bare_path, baseTip, pr.head_sha) : null;
      if (shared) {
        baseSha = shared;
        compareAsOf = mergedSha ? "merged" : "branched";
      }
    }

    const diffs: FileDiff[] =
      isRealCommit(pr.head_sha) && isRealCommit(baseSha)
        ? await computePrDiff(repo.bare_path, baseSha, pr.head_sha)
        : [];

    res.json({
      pr: { ...pr, ...prSides(req, repo, pr) },
      events: eventsRepo.listForPr(pr.id),
      diffs,
      compareBranch,
      compareSha: baseSha,
      /** Which version of compareBranch the redline is against: as it is
       * now (picked directly), where this PR branched from it, as it was
       * when this PR merged, or the snapshot taken when the PR opened. */
      compareAsOf,
    });
  })
);

prsRouter.delete<PrParams>("/:prId", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const pr = prRepo.get(req.params.prId);
  if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
  if (!requireOwner(req, res, repo)) return;

  prRepo.delete(pr.id);
  res.json({ ok: true, deleted: pr });
});

prsRouter.post<PrParams>(
  "/:prId/approve",
  asyncHandler(async (req, res) => {
    const repo = reposRepo.get(req.params.repoId);
    if (!repo) return res.status(404).json({ error: "repo not found" });
    const pr = prRepo.get(req.params.prId);
    if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
    const reviewer = requireReviewer(req, res, repo, pr);
    if (!reviewer) return;
    if (pr.status !== "open") return res.status(409).json({ error: `PR is already ${pr.status}` });

    try {
      const updated = await approvePr(pr.id, reviewer.username);
      res.json(updated);
    } catch (err) {
      res.status(422).json({ error: (err as Error).message });
    }
  })
);

prsRouter.post<PrParams>("/:prId/reject", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const pr = prRepo.get(req.params.prId);
  if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
  const reviewer = requireReviewer(req, res, repo, pr);
  if (!reviewer) return;
  if (pr.status !== "open") return res.status(409).json({ error: `PR is already ${pr.status}` });

  const updated = rejectPr(pr.id, reviewer.username, req.body?.comment ?? null);
  res.json(updated);
});

// "Revise on a new branch" makes the branch in the user's own local folder
// (in the browser), not here; this only records which PR it revises (see GET
// /repos/:repoId/branch-origin), so editing on it shows this PR's redline.
// The branch reaches the server when it's pushed, as the pusher's own.
prsRouter.post<PrParams>("/:prId/revision-origin", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const pr = prRepo.get(req.params.prId);
  if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
  const user = requireUser(req, res);
  if (!user) return;
  const blocked = pushBlockedReason(user, repo) ?? branchCreateBlockedReason(repo);
  if (blocked) return res.status(403).json({ error: blocked });
  const name = typeof req.body?.branch === "string" ? req.body.branch.trim() : "";
  if (!name) return res.status(400).json({ error: "branch is required" });
  // An existing branch's history is already settled.
  if (branchExists(repo.bare_path, name)) {
    return res.status(409).json({ error: `A branch named ${name} already exists on the server. Pick another name.` });
  }
  branchOriginsRepo.set(repo.id, name, pr.id);
  res.status(201).json({ branch: name, sourcePr: pr });
});

prsRouter.post<PrParams>("/:prId/comments", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const pr = prRepo.get(req.params.prId);
  if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
  const user = requireParty(req, res, repo);
  if (!user) return;
  if (!req.body?.comment) return res.status(400).json({ error: "comment is required" });

  const updated = addComment(pr.id, user.username, req.body.comment);
  res.json({ pr: updated, events: eventsRepo.listForPr(pr.id) });
});
