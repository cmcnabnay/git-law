import { Router } from "express";
import {
  reposRepo,
  prRepo,
  eventsRepo,
  approvePr,
  rejectPr,
  addComment,
  computePrDiff,
  reviewAccess,
  partyOf,
  prAuthorId,
  usersRepo,
  type PullRequest,
  type Repo,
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

    // A PR is always compared with the branch it was made from, as that
    // branch was when this one was first pushed (recorded on the PR), so
    // its redline never shifts as other PRs merge.
    const compareBranch = pr.base_branch ?? pr.target_branch;
    const baseSha = pr.base_sha;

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
