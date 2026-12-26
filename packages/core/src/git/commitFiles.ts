import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FileContent {
  path: string;
  content: Buffer;
}

const MISSING_REF = "0".repeat(40);

/**
 * Creates `branch` in the bare repo with one new commit on top of `parent`,
 * replacing the given files (which must already exist there) and leaving
 * every other file as it was. Returns the commit's sha.
 *
 * Works on a throwaway index, so it needs no worktree. The branch is only
 * made at the end, and only if it still doesn't exist. Unlike a push this
 * runs no hooks: the caller registers the pull request itself.
 */
export function commitFilesOnNewBranch(
  barePath: string,
  branch: string,
  parent: string,
  files: FileContent[],
  message: string,
  author: { name: string; email: string }
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "gitlaw-index-"));
  const env = {
    ...process.env,
    GIT_INDEX_FILE: path.join(dir, "index"),
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
  const git = (args: string[], input?: Buffer) =>
    execFileSync("git", ["-C", barePath, ...args], { env, input, stdio: "pipe" }).toString().trim();
  try {
    git(["check-ref-format", "--branch", branch]);
    git(["read-tree", parent]);
    for (const file of files) {
      const mode = git(["ls-tree", "-z", parent, "--", file.path]).match(/^(100\d{3}) blob /)?.[1];
      if (!mode) throw new Error(`${file.path} isn't a file in this version.`);
      const blob = git(["hash-object", "-w", "--stdin"], file.content);
      git(["update-index", "--cacheinfo", `${mode},${blob},${file.path}`]);
    }
    const tree = git(["write-tree"]);
    if (tree === git(["rev-parse", `${parent}^{tree}`])) throw new Error("Nothing was changed, so there's nothing to push.");
    const sha = git(["commit-tree", tree, "-p", parent, "-m", message]);
    git(["update-ref", `refs/heads/${branch}`, sha, MISSING_REF]);
    return sha;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
