import { Router } from "express";
import {
  reposRepo,
  prRepo,
  eventsRepo,
  approvePr,
  rejectPr,
  addComment,
  signPr,
  signaturePr,
  nextSignBranch,
  computePrDiff,
  reviewAccess,
  partyOf,
  pushBlockedReason,
  branchCreateBlockedReason,
  branchOriginsRepo,
  listBranches,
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

/** Who wrote the PR, who decides it (see negotiation.ts), and whether they
 * have signed it. */
function prSides(req: import("express").Request<any>, repo: Repo, pr: PullRequest) {
  const authorId = prAuthorId(repo, pr);
  const author = authorId ? usersRepo.get(authorId) : undefined;
  const review = reviewAccess(req.user, repo, pr);
  return {
    author: author ? { username: author.username, display_name: author.display_name } : null,
    canReview: review.canReview,
    reviewers: review.reviewers,
    reviewNote: review.reason,
    signed: signaturePr(pr) !== null,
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

    const signature = signaturePr(pr);
    res.json({
      pr: { ...pr, ...prSides(req, repo, pr) },
      signature: signature ? { id: signature.id, branch: signature.branch } : null,
      // Where the signed-in account's signature would go.
      signBranch: req.user ? nextSignBranch(repo.bare_path, req.user.username) : null,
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

// Signs the PR instead of approving it as it is: the reviewer's signed copy
// of its documents goes on a branch of theirs, opening a pull request for
// the other party (see signPr).
prsRouter.post<PrParams>("/:prId/sign", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const pr = prRepo.get(req.params.prId);
  if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
  const signer = requireReviewer(req, res, repo, pr);
  if (!signer) return;
  const blocked = pushBlockedReason(signer, repo) ?? branchCreateBlockedReason(repo);
  if (blocked) return res.status(403).json({ error: blocked });
  if (pr.status !== "open") return res.status(409).json({ error: `PR is already ${pr.status}` });
  const signature = signaturePr(pr);
  if (signature) return res.status(409).json({ error: `Your side already signed this, on ${signature.branch}.` });
  if (req.body?.headSha !== pr.head_sha) {
    return res.status(409).json({ error: "This pull request changed while you were signing. Reload the page and review it again." });
  }

  const sent: unknown[] = Array.isArray(req.body?.files) ? req.body.files : [];
  const files = sent.map((f: any) => ({
    path: typeof f?.path === "string" ? f.path : "",
    content: Buffer.from(typeof f?.contentBase64 === "string" ? f.contentBase64 : "", "base64"),
  }));
  // A .docx is a zip file, which starts with "PK".
  if (!files.length || files.some((f) => !/\.docx$/i.test(f.path) || f.content.toString("latin1", 0, 2) !== "PK")) {
    return res.status(400).json({ error: "Signing needs the signed .docx documents." });
  }
  try {
    res.status(201).json(signPr(pr.id, signer, files));
  } catch (err) {
    res.status(422).json({ error: (err as Error).message });
  }
});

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

// A branch made in the reviewer's local folder as they reject a PR (the
// only time the PR page offers it) is recorded as answering that PR, so the
// Local tab's editor shows the PR's redline on it. The branch itself only
// reaches the server when it's pushed.
prsRouter.post<PrParams>("/:prId/revision-origin", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const pr = prRepo.get(req.params.prId);
  if (!pr || pr.repo_id !== repo.id) return res.status(404).json({ error: "pull request not found" });
  const user = requireUser(req, res);
  if (!user) return;
  const blocked = pushBlockedReason(user, repo) ?? branchCreateBlockedReason(repo);
  if (blocked) return res.status(403).json({ error: blocked });
  if (pr.status !== "rejected") return res.status(409).json({ error: "Branches can only be made from a rejected pull request." });
  const name = typeof req.body?.branch === "string" ? req.body.branch.trim() : "";
  if (!name) return res.status(400).json({ error: "branch is required" });
  if (listBranches(repo.bare_path).some((b) => b.name === name)) {
    return res.status(409).json({ error: `A branch named ${name} already exists. Pick another name.` });
  }
  branchOriginsRepo.set(repo.id, name, pr.id);
  res.status(201).json({ branch: name });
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
