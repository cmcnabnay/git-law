import { Router } from "express";
import { createOrUpdatePr, usersRepo } from "@gitlaw/core";
import { isHookToken } from "../hookToken.js";

export const hookNotifyRouter = Router({ mergeParams: true });

// Internal endpoint — called only by each repo's post-receive hook, never
// by the web UI. It's reachable from outside (it sits under /api), so it
// only acts on notifications carrying the token this server gave the hook
// (see hookToken.ts); anything else could open or close PRs, or claim a
// branch, for anyone.
hookNotifyRouter.post<{ repoId: string }>("/", (req, res) => {
  if (!isHookToken(req.headers["x-gitlaw-hook-token"])) {
    return res.status(403).json({ error: "not a push this server ran" });
  }
  const { branch, newSha, oldSha, pusherId } = req.body ?? {};
  if (!branch || !newSha) return res.status(400).json({ error: "branch and newSha are required" });
  const pusher = typeof pusherId === "string" ? usersRepo.get(pusherId) : undefined;
  try {
    const pr = createOrUpdatePr(req.params.repoId, branch, newSha, {
      pusherId: pusher?.id ?? null,
      oldSha: typeof oldSha === "string" ? oldSha : undefined,
    });
    res.json({ ok: true, pr });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});
