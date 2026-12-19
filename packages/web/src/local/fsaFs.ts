/**
 * A Node `fs.promises`-shaped adapter over a real folder on the user's
 * machine, backed by the browser's File System Access API
 * (`FileSystemDirectoryHandle`). isomorphic-git only knows how to talk to
 * an `fs`-like object — this is what lets it read/write the user's actual
 * local clone instead of some in-memory or IndexedDB-only filesystem.
 *
 * isomorphic-git always passes paths rooted at whatever `dir` you give it
 * (we use `dir: "/"`), so every path handed to these methods is an
 * absolute-looking POSIX path relative to the picked folder, e.g.
 * "/.git/objects/ab/cdef...".
 */

import { loadStoredGitConfig, saveStoredGitConfig } from "./handleStore.js";

/** Which Git Law repo the folder is a clone of, for the stand-in config. */
export interface FsaRepo {
  id: string;
  cloneUrl: string;
  /** The signed-in account the folder is linked for: its stand-in
   * .git/config is kept per account. */
  userId: string;
}

const GIT_CONFIG_PATH = ".git/config";

// Checked by name: by the time it gets here the DOMException may already
// have been rewrapped by withPath (which keeps the name).
function isSecurityError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "SecurityError";
}

function defaultGitConfig(cloneUrl: string): string {
  return `[core]
\trepositoryformatversion = 0
\tfilemode = false
\tbare = false
[remote "origin"]
\turl = ${cloneUrl}
\tfetch = +refs/heads/*:refs/remotes/origin/*
`;
}

/** The origin URL always follows the site's current clone URL, so a
 * browser-linked clone keeps working if the server's address changes. */
function withCurrentOrigin(config: string, cloneUrl: string): string {
  return config.replace(/(\[remote "origin"\][^[]*?\burl\s*=\s*)[^\n]*/, `$1${cloneUrl}`);
}

function notFound(filepath: string): NodeJS.ErrnoException {
  const err = new Error(`ENOENT: no such file or directory, '${filepath}'`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

// "." and ".." segments show up in paths isomorphic-git hands us (e.g. the
// root itself as "."). The File System Access API rejects "." and ".." as
// entry names outright ("Name is not allowed"), so they have to be resolved
// away here rather than treated as literal folder names.
function segments(filepath: string): string[] {
  const out: string[] = [];
  for (const part of filepath.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
}

/** Chrome refuses some entries outright (a SecurityError) without saying
 * which one; name the path so the message points at the actual file. */
function withPath(err: unknown, filepath: string): unknown {
  if (err instanceof DOMException && !isNotFoundError(err)) {
    const wrapped = new Error(`${err.message} (Chrome refused access to "${filepath}")`);
    wrapped.name = err.name;
    return wrapped;
  }
  return err;
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === "NotFoundError" || err.name === "TypeMismatchError");
}

interface Stat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: number;
  mode: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
  gid: number;
  dev: number;
  ino: number;
}

function makeStat(isDir: boolean, size: number, mtimeMs: number): Stat {
  return {
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
    size,
    mode: isDir ? 0o40000 : 0o100644,
    mtimeMs,
    ctimeMs: mtimeMs,
    uid: 1,
    gid: 1,
    dev: 0,
    ino: 0,
  };
}

export class FsaFs {
  private root: FileSystemDirectoryHandle;
  // Directory handles get looked up over and over for the same prefixes
  // (every object read walks through .git/objects/, etc.) — a small cache
  // keyed by joined path avoids re-walking from the root every time.
  private dirCache = new Map<string, FileSystemDirectoryHandle>();

  private repo?: FsaRepo;

  constructor(root: FileSystemDirectoryHandle, repo?: FsaRepo) {
    this.root = root;
    this.repo = repo;
  }

  /** Chrome (159+) refuses .git/config with a SecurityError, even to read.
   * When it does, reads and writes of that one file go to a copy kept in
   * the browser's storage instead; the real file on disk is never touched,
   * so command-line git in the same folder is unaffected. */
  private isStandInConfig(filepath: string): boolean {
    return !!this.repo && segments(filepath).join("/") === GIT_CONFIG_PATH;
  }

  private async readStandInConfig(): Promise<string> {
    const repo = this.repo!;
    const stored = await loadStoredGitConfig(repo.userId, repo.id);
    return withCurrentOrigin(stored ?? defaultGitConfig(repo.cloneUrl), repo.cloneUrl);
  }

  private async getDirHandle(segs: string[], create: boolean): Promise<FileSystemDirectoryHandle> {
    const key = segs.join("/");
    const cached = this.dirCache.get(key);
    if (cached) return cached;

    let dir = this.root;
    let path = "";
    for (const seg of segs) {
      path = path ? `${path}/${seg}` : seg;
      const cachedStep = this.dirCache.get(path);
      if (cachedStep) {
        dir = cachedStep;
        continue;
      }
      try {
        dir = await dir.getDirectoryHandle(seg, { create });
      } catch (err) {
        if (isNotFoundError(err)) throw notFound(segs.join("/"));
        throw withPath(err, path);
      }
      this.dirCache.set(path, dir);
    }
    return dir;
  }

  private async getFileHandle(filepath: string, create: boolean): Promise<FileSystemFileHandle> {
    const segs = segments(filepath);
    const name = segs.pop();
    if (!name) throw notFound(filepath);
    const dir = await this.getDirHandle(segs, create);
    try {
      return await dir.getFileHandle(name, { create });
    } catch (err) {
      if (isNotFoundError(err)) throw notFound(filepath);
      throw withPath(err, filepath);
    }
  }

  promises = {
    readFile: async (filepath: string, opts?: string | { encoding?: string }): Promise<Uint8Array | string> => {
      const encoding = typeof opts === "string" ? opts : opts?.encoding;
      let buf: Uint8Array;
      try {
        const handle = await this.getFileHandle(filepath, false);
        const file = await handle.getFile();
        buf = new Uint8Array(await file.arrayBuffer());
      } catch (err) {
        if (!(this.isStandInConfig(filepath) && isSecurityError(err))) throw err;
        const text = await this.readStandInConfig();
        return encoding === "utf8" ? text : new TextEncoder().encode(text);
      }
      if (encoding === "utf8") return new TextDecoder().decode(buf);
      return buf;
    },

    writeFile: async (filepath: string, data: Uint8Array | string, _opts?: unknown): Promise<void> => {
      let handle: FileSystemFileHandle;
      try {
        handle = await this.getFileHandle(filepath, true);
      } catch (err) {
        if (!(this.isStandInConfig(filepath) && isSecurityError(err))) throw err;
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        await saveStoredGitConfig(this.repo!.userId, this.repo!.id, text);
        return;
      }
      const writable = await handle.createWritable();
      await writable.write(typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));
      await writable.close();
    },

    unlink: async (filepath: string): Promise<void> => {
      const segs = segments(filepath);
      const name = segs.pop();
      if (!name) throw notFound(filepath);
      const dir = await this.getDirHandle(segs, false);
      try {
        await dir.removeEntry(name);
      } catch (err) {
        if (isNotFoundError(err)) throw notFound(filepath);
        throw err;
      }
    },

    readdir: async (filepath: string): Promise<string[]> => {
      const dir = await this.getDirHandle(segments(filepath), false);
      const names: string[] = [];
      for await (const name of dir.keys()) names.push(name);
      return names;
    },

    mkdir: async (filepath: string): Promise<void> => {
      await this.getDirHandle(segments(filepath), true);
    },

    rmdir: async (filepath: string): Promise<void> => {
      const segs = segments(filepath);
      const name = segs.pop();
      if (!name) throw notFound(filepath);
      const dir = await this.getDirHandle(segs, false);
      try {
        await dir.removeEntry(name, { recursive: true });
      } catch (err) {
        if (isNotFoundError(err)) throw notFound(filepath);
        throw err;
      }
      // Any cached handle at or under this path is now stale — clearing the
      // whole cache is cheap next to correctness (rmdir is uncommon).
      this.dirCache.clear();
    },

    stat: async (filepath: string): Promise<Stat> => this.statImpl(filepath),
    lstat: async (filepath: string): Promise<Stat> => this.statImpl(filepath),

    // Real symlinks essentially never appear in a repo of legal documents,
    // and the File System Access API has no concept of them anyway — since
    // `stat`/`lstat` above never report a symlink, isomorphic-git never
    // calls readlink/symlink in practice, so these only exist to satisfy
    // the FsClient shape.
    readlink: async (filepath: string): Promise<string> => {
      throw new Error(`readlink not supported: ${filepath}`);
    },
    symlink: async (target: string, filepath: string): Promise<void> => {
      throw new Error(`symlink not supported: ${filepath} -> ${target}`);
    },
    // File System Access API has no concept of unix permission bits.
    chmod: async (_filepath: string, _mode: number): Promise<void> => {},
  };

  private async statImpl(filepath: string): Promise<Stat> {
    const segs = segments(filepath);
    if (segs.length === 0) return makeStat(true, 0, Date.now());
    const name = segs.pop()!;
    const dir = await this.getDirHandle(segs, false);
    try {
      const fileHandle = await dir.getFileHandle(name);
      const file = await fileHandle.getFile();
      return makeStat(false, file.size, file.lastModified);
    } catch (err) {
      if (this.isStandInConfig(filepath) && isSecurityError(err)) {
        const text = await this.readStandInConfig();
        return makeStat(false, new TextEncoder().encode(text).length, Date.now());
      }
      if (!isNotFoundError(err)) throw withPath(err, filepath);
    }
    try {
      await dir.getDirectoryHandle(name);
      return makeStat(true, 0, Date.now());
    } catch (err) {
      if (isNotFoundError(err)) throw notFound(filepath);
      throw withPath(err, filepath);
    }
  }
}

/** The FsaFs settings for `repo` as linked by `userId`. */
export function fsaRepo(repo: { id: string; cloneUrl: string }, userId: string): FsaRepo {
  return { id: repo.id, cloneUrl: repo.cloneUrl, userId };
}
