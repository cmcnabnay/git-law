import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function createBareRepo(barePath: string, defaultBranch: string = "main"): void {
  fs.mkdirSync(path.dirname(barePath), { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", defaultBranch, barePath]);
}

/** Points the bare repo's HEAD at `branch`, so clones check it out by default. */
export function setBareHead(barePath: string, branch: string): void {
  execFileSync("git", ["-C", barePath, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
}

/**
 * Installs a dependency-free Node.js post-receive hook (no bash/curl) that
 * notifies the Git Law API of every ref update. The hook never fails the
 * push, even if the API is unreachable — it only logs a warning to stderr,
 * since a contract negotiation shouldn't be blocked by the review server
 * being down.
 */
export function installPostReceiveHook(barePath: string, repoId: string, apiBaseUrl: string): void {
  const hookPath = path.join(barePath, "hooks", "post-receive");
  const url = `${apiBaseUrl}/api/repos/${repoId}/hook-notify`;
  const script = `#!/usr/bin/env node
const http = require("node:http");

let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const lines = input.trim().split("\\n").filter(Boolean);
  const requests = lines.map((line) => {
    const [oldSha, newSha, refname] = line.trim().split(" ");
    if (!refname || !refname.startsWith("refs/heads/")) return Promise.resolve();
    const branch = refname.slice("refs/heads/".length);
    // Who pushed, as Git Law's HTTP route told git (with a token proving it
    // was the route, so the notify endpoint can trust the pusher).
    const body = JSON.stringify({ branch, oldSha, newSha, pusherId: process.env.GITLAW_PUSHER_ID || null });
    const token = process.env.GITLAW_HOOK_TOKEN || "";
    return new Promise((resolve) => {
      const req = http.request(
        ${JSON.stringify(url)},
        { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-Gitlaw-Hook-Token": token } },
        (res) => { res.resume(); resolve(); }
      );
      req.on("error", (err) => {
        process.stderr.write("gitlaw: warning - could not reach Git Law API (" + err.message + "); push succeeded but the PR may not have been registered.\\n");
        resolve();
      });
      req.write(body);
      req.end();
    });
  });
  Promise.all(requests).then(() => process.exit(0));
});
`;
  fs.writeFileSync(hookPath, script, { mode: 0o755 });
}

/**
 * Installs a pre-receive hook that refuses pushes that update or delete a
 * branch the pusher may not change. Git Law's HTTP route sets, for every
 * web push:
 * - GITLAW_PUSH_BLOCKED: why the pusher can't push anything at all (not a
 *   party to the negotiation, or party B before the contract is sent);
 * - GITLAW_CREATE_BLOCKED: why new branches can't be made yet (the
 *   contract is still a draft), or empty;
 * - GITLAW_LOCKED_BRANCHES: JSON list of { branch, reason } for existing
 *   branches that belong to the other side of the negotiation (see
 *   negotiation.ts), the default branch included for the other side;
 * - GITLAW_PUSH_DEFAULT "1" or "0": whether the pusher may write the
 *   default branch (party A, until the contract is sent), which also covers
 *   a first push into an empty repo (its branch becomes the default).
 * When they're absent (a push made on the server itself) the hook allows it.
 */
export function installPreReceiveHook(barePath: string): void {
  const hookPath = path.join(barePath, "hooks", "pre-receive");
  const script = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");

let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const lines = input.trim().split("\\n").filter(Boolean);
  const blocked = process.env.GITLAW_PUSH_BLOCKED;
  if (blocked) {
    process.stderr.write("\\nGit Law: you can't push to this repo.\\n" + blocked + "\\n\\n");
    process.exit(1);
  }
  let locked = [];
  try { locked = JSON.parse(process.env.GITLAW_LOCKED_BRANCHES || "[]"); } catch { locked = []; }
  for (const line of lines) {
    const ref = line.trim().split(" ")[2] || "";
    if (!ref.startsWith("refs/heads/")) continue;
    const hit = locked.find((l) => "refs/heads/" + l.branch === ref);
    if (hit) {
      process.stderr.write(
        "\\nGit Law: you can't push to " + hit.branch + ".\\n" + hit.reason + "\\n" +
        "(git checkout -b my-changes, then git push -u origin my-changes)\\n\\n"
      );
      process.exit(1);
    }
  }

  const git = (...args) => {
    try { return execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); }
    catch { return ""; }
  };
  const defaultRef = git("symbolic-ref", "HEAD");
  const hasBranches = git("for-each-ref", "--count=1", "refs/heads/") !== "";

  // No new branches until the negotiation starts. (A first push into an
  // empty repo makes the default branch, so it doesn't count.)
  const createBlocked = process.env.GITLAW_CREATE_BLOCKED;
  if (createBlocked && hasBranches) {
    for (const line of lines) {
      const [oldSha, , ref] = line.trim().split(" ");
      if (/^0+$/.test(oldSha) && ref && ref.startsWith("refs/heads/") && ref !== defaultRef) {
        process.stderr.write(
          "\\nGit Law: you can't create " + ref.slice("refs/heads/".length) + ".\\n" + createBlocked + "\\n\\n"
        );
        process.exit(1);
      }
    }
  }

  const allowed = process.env.GITLAW_PUSH_DEFAULT;
  if (allowed === undefined || allowed === "1") process.exit(0);
  const branch = defaultRef.startsWith("refs/heads/") ? defaultRef.slice("refs/heads/".length) : defaultRef;

  for (const line of lines) {
    const ref = line.trim().split(" ")[2];
    if (ref === defaultRef || (!hasBranches && ref && ref.startsWith("refs/heads/"))) {
      process.stderr.write(
        "\\nGit Law: you can't push to " + (hasBranches ? branch : "an empty repo") + ".\\n" +
        (process.env.GITLAW_DEFAULT_REASON || "Only party A can push to it, until the contract is sent.") + "\\n" +
        "Push your changes on a new branch instead (git push origin HEAD:my-changes)\\n" +
        "and they'll open as a pull request.\\n\\n"
      );
      process.exit(1);
    }
  }
  process.exit(0);
});
`;
  fs.writeFileSync(hookPath, script, { mode: 0o755 });
}

export function commitAuthorEmail(barePath: string, sha: string): string | null {
  try {
    const out = execFileSync("git", ["-C", barePath, "log", "-1", "--format=%ae", sha], {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out || null;
  } catch {
    return null;
  }
}
