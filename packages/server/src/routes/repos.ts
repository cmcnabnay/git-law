import { Router } from "express";
import {
  createRepo,
  deleteRepo,
  reposRepo,
  usersRepo,
  collaboratorsRepo,
  canWriteDefaultBranch,
  branchAccess,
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
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

// Shown in the browser as these types when viewed inline; anything else
// (HTML included) is sent as plain text, so a pushed file is only ever
// displayed, never run as part of the site.
const INLINE_TYPES = new Set(
  Object.values(CONTENT_TYPES).filter((t) => /^(image|audio|video)\//.test(t) || t === "application/pdf")
);

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export const reposRouter = Router();

/** Who owns the repo, and whether the requester is that owner (the web UI
 * shows Settings and the approve/delete controls only when it is). The
 * server path of the bare repo is left out: visitors don't need it. */
/** The repo's branches, each with whether the signed-in account may change
 * it (see negotiation.ts) and who created it. */
function branchesFor(req: Request, repo: Repo) {
  return listBranches(repo.bare_path).map((b) => {
    const access = branchAccess(req.user, repo, b.name);
    return {
      ...b,
      canEdit: access.canEdit,
      lockedReason: access.reason,
      createdBy: access.createdBy
        ? { username: access.createdBy.username, display_name: access.createdBy.display_name }
        : null,
    };
  });
}

function publicRepo(req: Request, repo: Repo) {
  const { bare_path: _barePath, ...rest } = repo;
  const owner = repo.owner_id ? usersRepo.get(repo.owner_id) : undefined;
  return {
    ...rest,
    owner: owner ? { username: owner.username, display_name: owner.display_name } : null,
    isOwner: isOwner(req.user, repo),
    /** Owner or collaborator: may push to the default branch and approve PRs. */
    canPush: canWriteDefaultBranch(req.user, repo),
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
    branches: branchesFor(req, repo),
  });
});

reposRouter.delete("/:repoId", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  if (!requireOwner(req, res, repo)) return;
  deleteRepo(repo.id);
  res.json({ ok: true, deleted: { id: repo.id, name: repo.name } });
});

// Collaborators are managed from Settings, which only the owner sees.
reposRouter.get("/:repoId/collaborators", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  if (!requireOwner(req, res, repo)) return;
  res.json(collaboratorsRepo.list(repo.id).map((u) => ({ username: u.username, display_name: u.display_name })));
});

reposRouter.post("/:repoId/collaborators", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  if (!requireOwner(req, res, repo)) return;
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const user = username ? usersRepo.findByUsername(username) : undefined;
  if (!user) return res.status(404).json({ error: `No Git Law account named "${username}".` });
  if (user.id === repo.owner_id) return res.status(400).json({ error: "The owner already has access." });
  collaboratorsRepo.add(repo.id, user.id);
  res.status(201).json({ username: user.username, display_name: user.display_name });
});

reposRouter.delete("/:repoId/collaborators/:username", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  if (!requireOwner(req, res, repo)) return;
  const user = usersRepo.findByUsername(req.params.username);
  if (user) collaboratorsRepo.remove(repo.id, user.id);
  res.json({ ok: true });
});

reposRouter.get("/:repoId/branches", (req, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).json({ error: "repo not found" });
  res.json(branchesFor(req, repo));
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
    const type = contentTypeFor(filePath);
    const filename = encodeURIComponent(path.basename(filePath));
    // Anyone can push to a repo, so a file's bytes are untrusted: never let
    // the browser guess a type, and run any document (an SVG, say) opened
    // directly in a sandbox with no scripts and no access to the site.
    // PDFs are the exception: Chrome refuses to show a sandboxed PDF.
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.query.inline === "1") {
      const inlineType = INLINE_TYPES.has(type) ? type : "text/plain; charset=utf-8";
      res.setHeader("Content-Type", inlineType);
      res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${filename}`);
      if (inlineType !== "application/pdf") res.setHeader("Content-Security-Policy", "sandbox");
    } else {
      res.setHeader("Content-Type", type);
      res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${filename}`);
      res.setHeader("Content-Security-Policy", "sandbox");
    }
    res.send(buf);
  } catch (err) {
    res.status(404).json({ error: `could not read ${filePath} at ${rev}: ${(err as Error).message}` });
  }
});
