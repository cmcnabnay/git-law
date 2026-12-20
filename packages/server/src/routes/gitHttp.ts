/// <reference path="../types/git-http-backend.d.ts" />
import { Router } from "express";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import backend from "git-http-backend";
import { branchAccess, branchCreateBlockedReason, canPushDefault, listBranches, pushBlockedReason, reposRepo, usersRepo, type User } from "@gitlaw/core";
import { HOOK_TOKEN } from "../hookToken.js";

export const gitHttpRouter = Router();

/**
 * Serves every bare repo over git's smart HTTP protocol, so `git clone` /
 * `fetch` / `push` work from any machine against
 * `http(s)://<host>/repos/<repoId>.git`, not just from local filesystem
 * paths. `git-http-backend` parses the pkt-line request framing and hands
 * back which git subprocess to run (git-upload-pack for fetch/clone,
 * git-receive-pack for push, run with `--stateless-rpc`); we just spawn the
 * real `git` binary and pipe its stdio through the stream it gives us —
 * this route never re-implements any git wire-protocol logic itself.
 *
 * Mounted ahead of `express.json()` in app.ts, and safe even if it weren't:
 * body-parser only inspects requests whose Content-Type is
 * `application/json`, and git's requests use
 * `application/x-git-<service>-request`, so the raw body stream is never
 * touched before it gets here.
 *
 * Cloning and fetching are open to anyone. Pushing needs a Git Law
 * account: the browser's session cookie (the Local tab), or the username
 * and password git asks for on the command line (HTTP Basic auth). What
 * that account may change (see negotiation.ts) is enforced by the repo's
 * pre-receive hook, told through the GITLAW_* variables below.
 */
function basicAuthUser(header: string | undefined): User | undefined {
  if (!header?.startsWith("Basic ")) return undefined;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon === -1) return undefined;
  return usersRepo.authenticate(decoded.slice(0, colon), decoded.slice(colon + 1));
}

function isPush(req: import("express").Request): boolean {
  return req.query.service === "git-receive-pack" || req.path.endsWith("/git-receive-pack");
}

gitHttpRouter.all("/:repoId.git/*", (req: import("express").Request<{ repoId: string }>, res) => {
  const repo = reposRepo.get(req.params.repoId);
  if (!repo) return res.status(404).end("repo not found\n");

  let pusher: User | undefined;
  if (isPush(req)) {
    pusher = req.user ?? basicAuthUser(req.headers.authorization);
    if (!pusher) {
      // Makes command-line git ask for a username and password.
      res.setHeader("WWW-Authenticate", 'Basic realm="Git Law"');
      return res.status(401).end("Sign in to push: use your Git Law username and password.\n");
    }
  }
  // For a push, the repo's hooks are told who is pushing and which existing
  // branches belong to the other side (see negotiation.ts), which the
  // pre-receive hook refuses to let them change.
  const locked = pusher
    ? listBranches(repo.bare_path)
        .map((b) => ({ branch: b.name, access: branchAccess(pusher, repo, b.name) }))
        .filter((b) => !b.access.canEdit)
        .map((b) => ({ branch: b.branch, reason: b.access.reason }))
    : [];
  const env = {
    ...process.env,
    ...(pusher
      ? {
          GITLAW_PUSH_BLOCKED: pushBlockedReason(pusher, repo) ?? "",
          GITLAW_CREATE_BLOCKED: branchCreateBlockedReason(repo) ?? "",
          GITLAW_PUSH_DEFAULT: canPushDefault(pusher, repo) ? "1" : "0",
          GITLAW_DEFAULT_REASON: branchAccess(pusher, repo, repo.default_branch).reason ?? "",
          GITLAW_PUSHER: pusher.username,
          GITLAW_PUSHER_ID: pusher.id,
          GITLAW_LOCKED_BRANCHES: JSON.stringify(locked),
          GITLAW_HOOK_TOKEN: HOOK_TOKEN,
        }
      : {}),
  };

  const contentEncoding = req.headers["content-encoding"];
  const reqStream = contentEncoding === "gzip" ? req.pipe(zlib.createGunzip()) : req;

  reqStream
    .pipe(
      backend(req.url, (err, service) => {
        if (err) {
          res.statusCode = 500;
          return res.end(String(err));
        }
        res.setHeader("content-type", service.type);
        const proc = spawn(service.cmd, service.args.concat(repo.bare_path), { env });
        proc.stderr.on("data", (chunk: Buffer) => {
          console.error(`gitlaw: ${service.cmd} (${repo.id}): ${chunk.toString().trim()}`);
        });
        proc.stdout.pipe(service.createStream()).pipe(proc.stdin);
      })
    )
    .pipe(res);
});
