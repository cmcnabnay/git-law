import { Router } from "express";
import {
  createRepo,
  deleteRepo,
  reposRepo,
  usersRepo,
  prRepo,
  branchOriginsRepo,
  listBranches,
  readBlob,
  listTree,
  readWordDocument,
  loadConfig,
  repoCloneUrl,
  ensureDefaultBranch,
  type Repo,
} from "@gitlaw/core";
import path from "node:path";
import type { Request } from "express";
import { isOwner, requireOwner, requireUser } from "../auth.js";

const CONTENT_TYPES: Record<string, string> = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
};

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export const reposRouter = Router();

/** Who owns the repo, and whether the requester is that owner (the web UI
 * shows Settings and the approve/delete controls only when it is). The
 * server path of the bare repo is left out: visitors don't need it. */
function publicRepo(req: Request, repo: Repo) {
  const { bare_path: _barePath, ...rest } = repo;
  const owner = repo.owner_id ? usersRepo.get(repo.owner_id) : undefined;
  return {
    ...rest,
    owner: owner ? { username: owner.username, display_name: owner.display_name } : null,
    isOwner: isOwner(req.user, repo),
    cloneUrl: repoCloneUrl(loadConfig(), repo.id),
  };
}

reposRouter.post("/", (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const { name } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "name is required" });
  }
  const repo = createRepo({ name: name.trim(), ownerId: user.id });
  res.status(201).json(publicRepo(req, repo));
});

reposRouter.get("/", (req, res) => {
  const repos = reposRepo.list().map((r) => ({
    ...publicRepo(req, r),
    openPrCount: prRepo.listForRepo(r.id, "open").length,
  }));
  res.json(repos);
});

reposRouter.get("/:repoId", (req, res) => {
  const found = reposRepo.get(req.params.repoId);
  if (!found) return res.status(404).json({ error: "repo not found" });
  const repo = ensureDefaultBranch(found);
  res.json({
    ...publicRepo(req, repo),
    branches: listBranches(repo.bare_path),
  });
});

reposRouter.delete("/:repoId", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  if (!requireOwner(req, res, repo)) return;
  deleteRepo(repo.id);
  res.json({ ok: true, deleted: { id: repo.id, name: repo.name } });
});

reposRouter.get("/:repoId/branches", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  res.json(listBranches(repo.bare_path));
});

// The PR a branch was created from via "revision branch", if any —
// { pr: null } for any other branch.
reposRouter.get("/:repoId/branch-origin", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const branch = req.query.branch as string;
  if (!branch) return res.status(400).json({ error: "branch is required" });
  res.json({ pr: branchOriginsRepo.sourcePr(repo.id, branch) ?? null });
});

reposRouter.get("/:repoId/tree", (req, res) => {
  const found = reposRepo.get(req.params.repoId);
  if (!found) return res.status(404).json({ error: "repo not found" });
  const repo = ensureDefaultBranch(found);
  const ref = (req.query.ref as string) || repo.default_branch;
  try {
    res.json(listTree(repo.bare_path, ref));
  } catch (err) {
    res.status(404).json({ error: `could not list files at ${ref}: ${(err as Error).message}` });
  }
});

reposRouter.get("/:repoId/preview", async (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const rev = req.query.rev as string;
  const filePath = req.query.path as string;
  if (!rev || !filePath) return res.status(400).json({ error: "rev and path are required" });
  try {
    const buf = readBlob(repo.bare_path, rev, filePath);
    const { html } = await readWordDocument(buf, filePath);
    res.json({ html });
  } catch (err) {
    res.status(404).json({ error: `could not preview ${filePath} at ${rev}: ${(err as Error).message}` });
  }
});

reposRouter.get("/:repoId/blob", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  const rev = req.query.rev as string;
  const filePath = req.query.path as string;
  if (!rev || !filePath) return res.status(400).json({ error: "rev and path are required" });
  try {
    const buf = readBlob(repo.bare_path, rev, filePath);
    res.setHeader("Content-Type", contentTypeFor(filePath));
    res.setHeader("Content-Disposition", `attachment; filename="${path.basename(filePath)}"`);
    res.send(buf);
  } catch (err) {
    res.status(404).json({ error: `could not read ${filePath} at ${rev}: ${(err as Error).message}` });
  }
});
