import * as git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { FsaFs } from "./fsaFs.js";

export interface LocalBranchInfo {
  name: string;
  isCurrent: boolean;
  headSha: string;
  lastCommitMessage: string;
  lastCommitDate: string;
}

export interface LocalStatus {
  currentBranch: string | null;
  dirty: boolean;
  branches: LocalBranchInfo[];
}

export interface LocalFileEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

const DIR = "/";

export interface GitIdentity {
  name: string;
  email: string;
}

/** Reads `user.name`/`user.email` from this repo's own `.git/config`.
 * isomorphic-git never falls back to a machine-wide `~/.gitconfig` — the
 * File System Access permission is scoped to just this folder, so a fresh
 * clone on someone else's computer starts with neither field set, even if
 * they have a global git identity configured elsewhere. */
export async function getGitIdentity(fs: FsaFs): Promise<GitIdentity> {
  const [name, email] = await Promise.all([
    git.getConfig({ fs, dir: DIR, path: "user.name" }),
    git.getConfig({ fs, dir: DIR, path: "user.email" }),
  ]);
  return { name: name ?? "", email: email ?? "" };
}

export async function setGitIdentity(fs: FsaFs, identity: GitIdentity): Promise<void> {
  await git.setConfig({ fs, dir: DIR, path: "user.name", value: identity.name });
  await git.setConfig({ fs, dir: DIR, path: "user.email", value: identity.email });
}

export async function isGitWorkingRepo(root: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await root.getDirectoryHandle(".git");
    return true;
  } catch {
    return false;
  }
}

export async function currentBranch(fs: FsaFs): Promise<string | null> {
  const name = await git.currentBranch({ fs, dir: DIR, fullname: false, test: true });
  return name ?? null;
}

/** A file counts as dirty unless it's identically present in HEAD, the
 * working directory, and the index — mirrors `git status --porcelain`
 * being non-empty. */
export async function isDirty(fs: FsaFs): Promise<boolean> {
  const matrix = await git.statusMatrix({ fs, dir: DIR });
  return matrix.some(([, head, workdir, stage]) => !(head === 1 && workdir === 1 && stage === 1));
}

export async function listLocalBranches(fs: FsaFs): Promise<LocalBranchInfo[]> {
  const names = await git.listBranches({ fs, dir: DIR });
  const current = await currentBranch(fs);
  const branches: LocalBranchInfo[] = [];
  for (const name of names) {
    const log = await git.log({ fs, dir: DIR, ref: name, depth: 1 });
    const top = log[0];
    branches.push({
      name,
      isCurrent: name === current,
      headSha: top?.oid ?? "",
      lastCommitMessage: (top?.commit.message ?? "").split("\n")[0],
      lastCommitDate: top ? new Date(top.commit.committer.timestamp * 1000).toISOString() : "",
    });
  }
  return branches;
}

export async function getStatus(fs: FsaFs): Promise<LocalStatus> {
  const [branch, dirty, branches] = await Promise.all([currentBranch(fs), isDirty(fs), listLocalBranches(fs)]);
  return { currentBranch: branch, dirty, branches };
}

/** `git checkout <branch>` — isomorphic-git's own conflict detection (like
 * real git) refuses and throws when the working directory has changes that
 * checkout would overwrite, rather than silently discarding them. */
export async function checkoutBranch(fs: FsaFs, branch: string): Promise<void> {
  await git.checkout({ fs, dir: DIR, ref: branch, force: false });
}

/** Used for commits when the repo has no `user.name`/`user.email` set. */
export const PLACEHOLDER_IDENTITY: GitIdentity = { name: "Git Law user", email: "local@git-law.local" };

/** Who commits and merges made in the browser are by: the repo's own
 * `user.name`/`user.email` if set, else `fallbackName` (the signed-in Git
 * Law account), else a placeholder. Passed explicitly because the settings
 * isomorphic-git would read may be the browser's stand-in for .git/config. */
async function commitAuthor(fs: FsaFs, fallbackName?: string): Promise<GitIdentity> {
  let configured = await getGitIdentity(fs).catch(() => ({ name: "", email: "" }));
  // Older versions of the Local tab wrote the placeholder into the config
  // when linking a folder; treat that as not set.
  if (configured.name === PLACEHOLDER_IDENTITY.name && configured.email === PLACEHOLDER_IDENTITY.email) {
    configured = { name: "", email: "" };
  }
  return {
    name: configured.name || fallbackName || PLACEHOLDER_IDENTITY.name,
    email: configured.email || PLACEHOLDER_IDENTITY.email,
  };
}

export type FileChange = "added" | "modified" | "deleted";

export interface ChangedFile {
  path: string;
  change: FileChange;
}

/** Every file that differs from the last commit, like `git status`. */
export async function getChangedFiles(fs: FsaFs): Promise<ChangedFile[]> {
  const matrix = await git.statusMatrix({ fs, dir: DIR });
  const out: ChangedFile[] = [];
  for (const [path, head, workdir, stage] of matrix) {
    if (head === 1 && workdir === 1 && stage === 1) continue; // unchanged
    if (head === 0 && workdir === 0) continue; // staged then deleted: nothing to commit
    out.push({ path, change: head === 0 ? "added" : workdir === 0 ? "deleted" : "modified" });
  }
  return out;
}

/** `git add <paths> && git commit -m <message>` on whatever branch is
 * checked out: just the given files, or every changed file when `paths`
 * is left out (`git add -A`). Throws instead of committing when none of
 * them has changed.
 *
 * The author is passed explicitly rather than left for isomorphic-git to
 * look up, because the settings it would read may be the browser's
 * stand-in for .git/config (Chrome refuses the real one): the repo's
 * `user.name`/`user.email` if set, else `fallbackName` (the signed-in Git
 * Law account), else a placeholder. */
export async function addAndCommit(
  fs: FsaFs,
  message: string,
  fallbackName?: string,
  paths?: string[]
): Promise<{ sha: string }> {
  const wanted = paths ? new Set(paths) : null;
  const changed = (await getChangedFiles(fs)).filter((f) => !wanted || wanted.has(f.path));
  if (changed.length === 0) {
    throw new Error("Nothing to commit: none of these files has changed.");
  }
  for (const f of changed) {
    if (f.change === "deleted") await git.remove({ fs, dir: DIR, filepath: f.path });
    else await git.add({ fs, dir: DIR, filepath: f.path });
  }
  const author = await commitAuthor(fs, fallbackName);
  const sha = await git.commit({ fs, dir: DIR, message, author, committer: author });
  return { sha };
}

/** `git add -A && git commit -m <message>`. */
export async function addAndCommitAll(fs: FsaFs, message: string, fallbackName?: string): Promise<{ sha: string }> {
  return addAndCommit(fs, message, fallbackName);
}

export interface FileCommit {
  oid: string;
  message: string;
  authorName: string;
  /** ISO time the commit was made. */
  date: string;
  /** Whether the server already has this commit (as of the last fetch or push). */
  pushed: boolean;
}

async function remoteOidOf(fs: FsaFs, branch: string): Promise<string | null> {
  return git.resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${branch}` }).catch(() => null);
}

/** The tips of every branch on the server, as of the last fetch or push. */
async function remoteTips(fs: FsaFs): Promise<string[]> {
  const names = await git.listBranches({ fs, dir: DIR, remote: "origin" }).catch(() => [] as string[]);
  const tips = await Promise.all(
    names
      .filter((n) => n !== "HEAD")
      .map((n) => git.resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${n}` }).catch(() => null))
  );
  return [...new Set(tips.filter((t): t is string => !!t))];
}

/** The server has `oid` on some branch: it's one of `tips` or an ancestor of
 * one. A new branch made off someone else's work already shares their
 * commits with the server, before it's pushed itself. */
async function onRemote(fs: FsaFs, oid: string, tips: string[]): Promise<boolean> {
  for (const tip of tips) {
    if (tip === oid) return true;
    if (await git.isDescendent({ fs, dir: DIR, oid: tip, ancestor: oid, depth: -1 })) return true;
  }
  return false;
}

/** Whether the server has `branch` at all (as of the last fetch or push). */
export async function isPublished(fs: FsaFs, branch: string): Promise<boolean> {
  return (await remoteOidOf(fs, branch)) !== null;
}

/** The newest commit on `branch` that changed `filepath`, like the
 * "last commit" line above a file on GitHub (`git log -1 <branch> -- <file>`).
 * Null when the file has never been committed on this branch. */
export async function lastCommitForFile(fs: FsaFs, branch: string, filepath: string): Promise<FileCommit | null> {
  let entries: Awaited<ReturnType<typeof git.log>>;
  try {
    entries = await git.log({ fs, dir: DIR, ref: branch, filepath, depth: 1, force: true });
  } catch {
    return null;
  }
  const top = entries[0];
  if (!top) return null;
  return {
    oid: top.oid,
    message: top.commit.message.split("\n")[0],
    authorName: top.commit.author.name,
    date: new Date(top.commit.author.timestamp * 1000).toISOString(),
    pushed: await onRemote(fs, top.oid, await remoteTips(fs)),
  };
}

/** How many commits on `branch` the server doesn't have on any branch yet
 * (what Push would send), counted back from the branch tip; stops counting
 * at 100. */
export async function unpushedCount(fs: FsaFs, branch: string): Promise<number> {
  const local = await git.resolveRef({ fs, dir: DIR, ref: `refs/heads/${branch}` }).catch(() => null);
  if (!local) return 0;
  if (local === (await remoteOidOf(fs, branch))) return 0;
  const tips = await remoteTips(fs);
  let count = 0;
  for (const entry of await git.log({ fs, dir: DIR, ref: branch, depth: 100 })) {
    if (await onRemote(fs, entry.oid, tips)) break;
    count++;
  }
  return count;
}

/** True when the branch has commits the remote doesn't (as far as the last
 * fetch or push knows) — what Push would send. */
export async function hasUnpushedCommits(fs: FsaFs, branch: string): Promise<boolean> {
  const [local, remote] = await Promise.all([
    git.resolveRef({ fs, dir: DIR, ref: `refs/heads/${branch}` }).catch(() => null),
    git.resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${branch}` }).catch(() => null),
  ]);
  return local !== null && local !== remote;
}

/** `git push -u origin <branch>` — pushes, then records the same
 * upstream-tracking config a real `-u` push would. Returns false, without
 * contacting the server, when the branch has nothing the remote doesn't
 * already have (as far as the last fetch or push knows). */
export async function pushBranch(fs: FsaFs, branch: string): Promise<boolean> {
  const [local, remote] = await Promise.all([
    git.resolveRef({ fs, dir: DIR, ref: `refs/heads/${branch}` }),
    git.resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${branch}` }).catch(() => null),
  ]);
  if (local === remote) return false;
  await git.push({ fs, http, dir: DIR, remote: "origin", ref: branch });
  await git.setConfig({ fs, dir: DIR, path: `branch.${branch}.remote`, value: "origin" });
  await git.setConfig({ fs, dir: DIR, path: `branch.${branch}.merge`, value: `refs/heads/${branch}` });
  return true;
}

export async function fetchOrigin(fs: FsaFs): Promise<void> {
  await git.fetch({ fs, http, dir: DIR, remote: "origin" });
}

/** `git clone <url>` into an already-picked (empty) folder — `singleBranch`
 * defaults to false, so every branch is fetched as a remote-tracking ref,
 * matching a real terminal clone; only the default branch is checked out,
 * same as the terminal. Pair with `syncFromRemote` right after to also
 * create local branches for every other remote branch. */
export async function cloneRepo(fs: FsaFs, url: string): Promise<void> {
  await git.clone({ fs, http, dir: DIR, url });
}

/** Remote-tracking branch short names under `origin/`, excluding the
 * symbolic `HEAD`. */
export async function remoteBranchNames(fs: FsaFs): Promise<string[]> {
  const names = await git.listBranches({ fs, dir: DIR, remote: "origin" });
  return names.filter((n) => n !== "HEAD");
}

export interface BranchDifference {
  name: string;
  /** Commits here the server doesn't have on this branch (Push sends them). */
  ahead: number;
  /** Commits on the server's branch that aren't here (Sync pulls them). */
  behind: number;
}

export interface RemoteComparison {
  /** Branches on both sides that point at different commits. */
  differing: BranchDifference[];
  /** Branches on the server you don't have locally yet. */
  newOnServer: string[];
  /** Local branches the server doesn't have: never pushed, or deleted there. */
  notOnServer: string[];
}

/** Commits reachable from `from` but not from `exclude` (`git rev-list
 * --count exclude..from`), looking back at most `limit` commits. */
async function countMissing(fs: FsaFs, from: string, exclude: string, limit = 500): Promise<number> {
  const seen = new Set((await git.log({ fs, dir: DIR, ref: exclude, depth: limit })).map((c) => c.oid));
  return (await git.log({ fs, dir: DIR, ref: from, depth: limit })).filter((c) => !seen.has(c.oid)).length;
}

/**
 * How the local folder differs from the server, branch by branch, like
 * `git fetch` then `git status` for every branch. Fetches first unless
 * `fetch` is false (e.g. just after a Sync, which already fetched).
 */
export async function compareWithRemote(fs: FsaFs, { fetch = true } = {}): Promise<RemoteComparison> {
  if (fetch) await fetchOrigin(fs);
  const local = await git.listBranches({ fs, dir: DIR });
  const remote = await remoteBranchNames(fs);
  const result: RemoteComparison = {
    differing: [],
    newOnServer: remote.filter((n) => !local.includes(n)),
    notOnServer: local.filter((n) => !remote.includes(n)),
  };
  for (const name of local.filter((n) => remote.includes(n))) {
    const mine = await git.resolveRef({ fs, dir: DIR, ref: `refs/heads/${name}` });
    const theirs = await git.resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${name}` });
    if (mine === theirs) continue;
    result.differing.push({
      name,
      ahead: await countMissing(fs, mine, theirs),
      behind: await countMissing(fs, theirs, mine),
    });
  }
  return result;
}

export interface SyncResult {
  /** New local branches made for remote branches you didn't have. */
  created: string[];
  /** Branches moved forward to match the remote (no merge needed). */
  updated: string[];
  /** The current branch, if a merge commit was needed to combine it. */
  merged: string[];
  /** The current branch, left alone because of uncommitted changes. */
  skippedDirty: string[];
  /** Branches you've committed to that also changed on the remote; only the
   * current branch is merged (like git pull), the others are left alone. */
  diverged: string[];
  /** The current branch, when merging hit conflicting edits. */
  conflicted: string[];
}

/**
 * Like `git pull`, for every branch: fetches, makes a local branch for each
 * new remote branch, fast-forwards local branches that are behind, and
 * merges the remote into the current branch when both have new commits
 * (stopping without changes if the edits conflict). The checked-out
 * branch is only touched with a clean working tree, so uncommitted edits
 * are never overwritten.
 */
export async function syncFromRemote(fs: FsaFs, fallbackName?: string): Promise<SyncResult> {
  await fetchOrigin(fs);
  const result: SyncResult = { created: [], updated: [], merged: [], skippedDirty: [], diverged: [], conflicted: [] };
  const localNames = new Set(await git.listBranches({ fs, dir: DIR }));
  const current = await currentBranch(fs);
  const dirty = current ? await isDirty(fs) : false;

  for (const name of await remoteBranchNames(fs)) {
    const remoteOid = await git.resolveRef({ fs, dir: DIR, ref: `refs/remotes/origin/${name}` });
    if (!localNames.has(name)) {
      await git.branch({ fs, dir: DIR, ref: name, object: remoteOid, checkout: false });
      result.created.push(name);
      continue;
    }
    const localOid = await git.resolveRef({ fs, dir: DIR, ref: `refs/heads/${name}` });
    if (localOid === remoteOid) continue;
    // Already has everything the remote has (local is ahead): nothing to pull.
    if (await git.isDescendent({ fs, dir: DIR, oid: localOid, ancestor: remoteOid, depth: -1 })) continue;
    const behindOnly = await git.isDescendent({ fs, dir: DIR, oid: remoteOid, ancestor: localOid, depth: -1 });

    if (name !== current) {
      if (behindOnly) {
        await git.writeRef({ fs, dir: DIR, ref: `refs/heads/${name}`, value: remoteOid, force: true });
        result.updated.push(name);
      } else {
        result.diverged.push(name);
      }
      continue;
    }

    if (dirty) {
      result.skippedDirty.push(name);
      continue;
    }
    try {
      const author = await commitAuthor(fs, fallbackName);
      await git.merge({
        fs,
        dir: DIR,
        ours: name,
        theirs: `refs/remotes/origin/${name}`,
        author,
        committer: author,
        message: `Merge remote-tracking branch 'origin/${name}'`,
      });
    } catch (err: any) {
      // Two different edits to the same .docx can't be combined line by line.
      if (["MergeConflictError", "MergeNotSupportedError"].includes(err?.code ?? err?.name)) {
        result.conflicted.push(name);
        continue;
      }
      throw err;
    }
    // merge only moves the branch; this writes its files into the folder.
    await git.checkout({ fs, dir: DIR, ref: name });
    (behindOnly ? result.updated : result.merged).push(name);
  }
  return result;
}

/** `git checkout -b <newBranch> <fromBranch>`. */
/** Creates `newBranch` at `fromBranch`'s commit and checks it out. `git.branch`'s
 * own `checkout` option only repoints the `HEAD` ref — it never writes the
 * target commit's files into the working directory or index (that's what
 * `git.checkout` does), so without the explicit checkout below the working
 * tree is silently left showing whatever branch was checked out before. */
/** Syncs the whole folder with the server (like the Local tab's Sync: see
 * syncFromRemote), then makes `newBranch` at `commit` (e.g. a pull request's
 * latest commit) and switches to it — `git pull` for every branch, then
 * `git checkout -b <newBranch> <commit>`. Nothing is sent to the server: the
 * branch reaches it when it's pushed. Refuses with uncommitted changes, which
 * switching could overwrite. Returns what the sync did. */
export async function createBranchFromCommit(
  fs: FsaFs,
  newBranch: string,
  commit: string,
  fallbackName?: string
): Promise<SyncResult> {
  if ((await git.listBranches({ fs, dir: DIR })).includes(newBranch)) {
    throw new Error(`Your folder already has a branch named ${newBranch}. Pick another name.`);
  }
  if (await isDirty(fs)) {
    throw new Error("Your folder has uncommitted changes. Commit them first, then create the branch.");
  }
  const synced = await syncFromRemote(fs, fallbackName);
  if ((await git.listBranches({ fs, dir: DIR })).includes(newBranch)) {
    // The sync brought down a server branch with this name.
    throw new Error(`A branch named ${newBranch} already exists on the server. Pick another name.`);
  }
  await git.branch({ fs, dir: DIR, ref: newBranch, object: commit, checkout: false });
  await git.checkout({ fs, dir: DIR, ref: newBranch, force: false });
  return synced;
}

export async function createBranch(fs: FsaFs, newBranch: string, fromBranch: string): Promise<void> {
  await git.branch({ fs, dir: DIR, ref: newBranch, object: fromBranch, checkout: false });
  await git.checkout({ fs, dir: DIR, ref: newBranch, force: false });
}

/** Lists the real files sitting in the working directory right now (not
 * what's committed at some ref) — size and mtime come straight from the
 * File System Access handle, so this reflects unsaved edits made outside
 * the app (e.g. in Word) just as accurately as a real file manager would. */
export async function listWorkingFiles(fs: FsaFs): Promise<LocalFileEntry[]> {
  async function walk(dir: string): Promise<LocalFileEntry[]> {
    const names = await fs.promises.readdir(dir);
    const out: LocalFileEntry[] = [];
    for (const name of names) {
      if (dir === "" && name === ".git") continue;
      const full = dir === "" ? name : `${dir}/${name}`;
      const stat = await fs.promises.stat(full);
      if (stat.isDirectory()) {
        out.push(...(await walk(full)));
      } else {
        out.push({ path: full, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    return out;
  }
  return walk("");
}
