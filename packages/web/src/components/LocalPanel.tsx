import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import type { Repo, User } from "../api/client.js";
import { formatBytes } from "../format.js";
import { FsaFs, fsaRepo } from "../local/fsaFs.js";
import { useAuth } from "../context/auth.js";
import {
  saveDirHandle,
  loadDirHandle,
  clearDirHandle,
  queryReadWritePermission,
  requestReadWritePermission,
} from "../local/handleStore.js";
import {
  isGitWorkingRepo,
  getStatus,
  checkoutBranch,
  syncFromRemote,
  compareWithRemote,
  type RemoteComparison,
  createBranch,
  listWorkingFiles,
  getChangedFiles,
  type ChangedFile,
  type LocalStatus,
  type LocalFileEntry,
} from "../local/localGit.js";

// The Local tab: the linked folder's files, like the Remote tab's list.
// Clicking one opens it on its own page (LocalFilePage), which is where
// editing, Commit and Push happen.

type Phase = "checking" | "no-handle" | "needs-permission" | "not-a-repo" | "ready";


const SUPPORTED = typeof window !== "undefined" && "showDirectoryPicker" in window;

/** The link to a local folder belongs to the signed-in account, so the
 * Local tab asks for one first. Switching accounts remounts the panel. */
export function LocalPanel({ repo }: { repo: Repo }) {
  const { user } = useAuth();
  const location = useLocation();
  if (user === undefined) return <p>Loading...</p>;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return (
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Sign in to use a local clone</h3>
        <p style={{ color: "var(--muted)", fontSize: 13 }}>
          The folder you link here is saved for your account, so other people using this browser don't see it.
        </p>
        <Link to={`/login?next=${next}`}>
          <button className="primary">Sign in</button>
        </Link>
      </div>
    );
  }
  return <LinkedLocalPanel key={user.id} repo={repo} user={user} />;
}

function LinkedLocalPanel({ repo, user }: { repo: Repo; user: User }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [handle, setHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [permission, setPermission] = useState<PermissionState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [tree, setTree] = useState<LocalFileEntry[]>([]);
  const [treeError, setTreeError] = useState<string | null>(null);

  const [changes, setChanges] = useState<ChangedFile[]>([]);

  const [busy, setBusy] = useState<string | null>(null);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  // How the folder differs from the server; null while checking.
  const [remoteDiff, setRemoteDiff] = useState<RemoteComparison | null>(null);
  const [remoteCheck, setRemoteCheck] = useState<"checking" | "done" | "failed">("checking");

  const [showCreateBranch, setShowCreateBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [newBranchFrom, setNewBranchFrom] = useState("");

  async function init() {
    setError(null);
    const stored = await loadDirHandle(user.id, repo.id);
    if (!stored) {
      setPhase("no-handle");
      return;
    }
    setHandle(stored);
    const perm = await queryReadWritePermission(stored);
    setPermission(perm);
    if (perm !== "granted") {
      setPhase("needs-permission");
      return;
    }
    await afterGranted(stored);
  }

  useEffect(() => {
    if (SUPPORTED) init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.id]);

  async function afterGranted(dirHandle: FileSystemDirectoryHandle) {
    const isRepo = await isGitWorkingRepo(dirHandle);
    if (!isRepo) {
      setPhase("not-a-repo");
      return;
    }
    // No identity is written here: commits pick their author when they're
    // made (see addAndCommitAll), using the signed-in account's name.
    setPhase("ready");
    await refreshStatus(dirHandle);
    checkRemote(dirHandle);
  }

  /** Compares the folder with the server (fetching first unless `fetch` is
   * false), for the status line next to Sync. Never throws: an unreachable
   * server just shows as unknown. */
  async function checkRemote(dirHandle: FileSystemDirectoryHandle, fetch = true) {
    setRemoteCheck("checking");
    try {
      setRemoteDiff(await compareWithRemote(new FsaFs(dirHandle, fsaRepo(repo, user.id)), { fetch }));
      setRemoteCheck("done");
    } catch {
      setRemoteCheck("failed");
    }
  }

  // Coming back to the tab re-checks: the other side may have pushed.
  useEffect(() => {
    if (phase !== "ready" || !handle) return;
    const onFocus = () => {
      if (document.visibilityState === "visible") checkRemote(handle);
    };
    document.addEventListener("visibilitychange", onFocus);
    return () => document.removeEventListener("visibilitychange", onFocus);
  }, [phase, handle]); // eslint-disable-line react-hooks/exhaustive-deps

  async function refreshStatus(dirHandle: FileSystemDirectoryHandle) {
    setError(null);
    try {
      const fs = new FsaFs(dirHandle, fsaRepo(repo, user.id));
      const [s, changed] = await Promise.all([getStatus(fs), getChangedFiles(fs)]);
      setStatus(s);
      setChanges(changed);
      if (s.currentBranch) {
        setTreeError(null);
        try {
          setTree(await listWorkingFiles(fs));
        } catch (e: any) {
          setTreeError(e.message);
        }
      } else {
        setTree([]);
      }
    } catch (e: any) {
      setError(e.message);
    }
  }

  useEffect(() => {
    if (status?.branches?.length && !newBranchFrom) {
      setNewBranchFrom(status.currentBranch ?? status.branches[0].name);
    }
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleChooseFolder() {
    setError(null);
    try {
      const picked = await window.showDirectoryPicker({ mode: "readwrite" });
      await saveDirHandle(user.id, repo.id, picked);
      setHandle(picked);
      setPermission("granted");
      await afterGranted(picked);
    } catch (e: any) {
      if (e?.name !== "AbortError") setError(e.message);
    }
  }

  async function handleGrantAccess() {
    if (!handle) return;
    setError(null);
    try {
      const perm = await requestReadWritePermission(handle);
      setPermission(perm);
      if (perm === "granted") await afterGranted(handle);
      else setError("Access was not granted — the Local tab can't read or write this folder without it.");
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function handleForget() {
    await clearDirHandle(user.id, repo.id);
    setHandle(null);
    setPermission(null);
    setStatus(null);
    setTree([]);
    setPhase("no-handle");
  }

  async function handleCheckout(branch: string) {
    if (!handle) return;
    setBusy("checkout");
    setError(null);
    try {
      const fs = new FsaFs(handle, fsaRepo(repo, user.id));
      await checkoutBranch(fs, branch);
      await refreshStatus(handle);
      checkRemote(handle, false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  async function handleSync() {
    if (!handle) return;
    setBusy("sync");
    setError(null);
    setSyncMsg(null);
    try {
      const fs = new FsaFs(handle, fsaRepo(repo, user.id));
      const r = await syncFromRemote(fs, user.display_name);
      const list = (names: string[]) => names.join(", ");
      const parts: string[] = [];
      if (r.updated.length) parts.push(`Pulled the latest commits into ${list(r.updated)}.`);
      if (r.merged.length) parts.push(`Merged the remote's new commits into ${list(r.merged)}.`);
      if (r.created.length) parts.push(`New branch${r.created.length === 1 ? "" : "es"} from the remote: ${list(r.created)}.`);
      if (r.skippedDirty.length)
        parts.push(`${list(r.skippedDirty)} has new commits on the remote, but you have uncommitted changes. Commit them, then Sync again.`);
      if (r.conflicted.length)
        parts.push(`${list(r.conflicted)} couldn't be merged: you and the remote changed the same files. Nothing was changed; resolve it from the command line with git pull.`);
      if (r.diverged.length)
        parts.push(`${list(r.diverged)} changed both here and on the remote; switch to ${r.diverged.length === 1 ? "it" : "each"} and Sync to merge.`);
      setSyncMsg(parts.length ? parts.join(" ") : "Already up to date.");
      await refreshStatus(handle);
      await checkRemote(handle, false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  async function handleCreateBranch(e: React.FormEvent) {
    e.preventDefault();
    if (!handle || !newBranchName.trim() || !newBranchFrom || createBlocked) return;
    setBusy("branch");
    setError(null);
    try {
      const fs = new FsaFs(handle, fsaRepo(repo, user.id));
      await createBranch(fs, newBranchName.trim(), newBranchFrom);
      setNewBranchName("");
      setShowCreateBranch(false);
      await refreshStatus(handle);
      checkRemote(handle, false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  const changeByPath = new Map(changes.map((c) => [c.path, c.change]));
  // Branches on the server that belong to the other side: read-only here.
  const lockedBranches = new Map((repo.branches ?? []).filter((b) => !b.canEdit).map((b) => [b.name, b]));
  const currentLock = status?.currentBranch ? lockedBranches.get(status.currentBranch) : undefined;
  const deleted = changes.filter((c) => c.change === "deleted");
  // What Sync would bring in: commits behind, plus branches new on the server.
  const toPull = remoteDiff
    ? remoteDiff.differing.reduce((n, d) => n + d.behind, 0) + remoteDiff.newOnServer.length
    : 0;
  // New branches wait for the negotiation to start, and for the folder to
  // have everything on the server: a branch made from an out-of-date copy
  // would propose changes against an old version of the contract.
  const createBlocked =
    repo.branchCreateBlockedReason ??
    (remoteCheck === "checking"
      ? "Checking the server for changes first…"
      : toPull
        ? `The server has changes your folder doesn't (${toPull === 1 ? "1 update" : `${toPull} updates`}). Click Sync to bring them in, then create your branch.`
        : null);

  if (!SUPPORTED) {
    return (
      <div className="card">
        <h3 style={{ marginTop: 0, color: "var(--danger)" }}>Not supported in this browser</h3>
        <p style={{ color: "var(--muted)", fontSize: 13 }}>
          The Local tab uses the File System Access API to read and write a real folder on your machine, which is
          currently only available in Chromium-based browsers (Chrome, Edge). Use the Remote tab instead, or reopen
          this page in Chrome/Edge.
        </p>
      </div>
    );
  }

  if (phase === "checking") return <p>Loading...</p>;

  if (phase === "no-handle") {
    return (
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Link a local clone</h3>
        <p style={{ color: "var(--muted)", fontSize: 13 }}>
          Choose the folder on this machine where you've cloned this repo. Everything below then runs against that
          real folder — real commits, real branches, real pushes — using your browser's own file access, no install
          required. The link is saved for your account (<strong>{user.username}</strong>) in this browser.
        </p>
        <button className="primary" onClick={handleChooseFolder}>
          Choose folder…
        </button>
        {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      </div>
    );
  }

  if (phase === "needs-permission") {
    return (
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Reconnect to {handle?.name}</h3>
        <p style={{ color: "var(--muted)", fontSize: 13 }}>
          Your browser needs you to re-confirm access to this folder{permission === "denied" ? " (access was denied)" : ""}.
        </p>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="primary" onClick={handleGrantAccess}>
            Grant access
          </button>
          <button onClick={handleForget}>Choose a different folder</button>
        </div>
        {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      </div>
    );
  }

  if (phase === "not-a-repo") {
    return (
      <div className="card">
        <h3 style={{ marginTop: 0, color: "var(--danger)" }}>Not a git repo</h3>
        <p style={{ color: "var(--danger)" }}>"{handle?.name}" doesn't have a .git folder in it.</p>
        <button onClick={handleForget}>Choose a different folder</button>
      </div>
    );
  }

  if (!status) {
    return (
      <div>
        <p>Loading...</p>
        {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      </div>
    );
  }

  return (
    <div>
      <div className="repo-toolbar">
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <select value={status.currentBranch ?? ""} onChange={(e) => handleCheckout(e.target.value)} disabled={busy !== null}>
            {status.branches.map((b) => (
              <option key={b.name} value={b.name}>
                {lockedBranches.has(b.name) ? `🔒 ${b.name}` : b.name}
              </option>
            ))}
          </select>
          <span style={{ color: "var(--muted)", fontSize: 13 }}>
            {status.dirty ? "uncommitted changes" : "clean"} · <span className="mono">{handle?.name}</span>
          </span>
          {currentLock && (
            <span className="change-tag deleted" title={currentLock.lockedReason ?? undefined}>
              read-only{currentLock.createdBy ? `: ${currentLock.createdBy.username}'s branch` : ""}
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            onClick={handleSync}
            disabled={busy !== null}
            className={toPull ? "primary" : ""}
            title={toPull ? "The server has changes you don't have yet." : undefined}
          >
            {busy === "sync" ? "Syncing…" : toPull ? `Sync ↓${toPull}` : "Sync"}
          </button>
          <button
            onClick={() => setShowCreateBranch((v) => !v)}
            disabled={busy !== null || !!createBlocked}
            title={createBlocked ?? undefined}
          >
            Create branch
          </button>
          <button onClick={handleForget} disabled={busy !== null}>
            Unlink
          </button>
        </div>
      </div>

      {repo.branchCreateBlockedReason && (
        <div className="locked-note">
          <strong>Can't create a branch yet.</strong> {repo.branchCreateBlockedReason}
        </div>
      )}

      {showCreateBranch && !createBlocked && (
        <form className="card" onSubmit={handleCreateBranch}>
          <h4 style={{ marginTop: 0 }}>Create a new branch</h4>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ fontSize: 13 }}>
              Branch off of
              <br />
              <select value={newBranchFrom} onChange={(e) => setNewBranchFrom(e.target.value)}>
                {status.branches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ fontSize: 13, flex: 1, minWidth: 180 }}>
              New branch name
              <br />
              <input value={newBranchName} onChange={(e) => setNewBranchName(e.target.value)} placeholder="feature-x" />
            </label>
            <button className="primary" disabled={busy !== null || !newBranchName.trim()}>
              {busy === "branch" ? "Creating…" : "Create & switch"}
            </button>
          </div>
        </form>
      )}

      <SyncStatus
        check={remoteCheck}
        diff={remoteDiff}
        current={status.currentBranch}
        branchWaits={!repo.branchCreateBlockedReason}
      />
      {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      {syncMsg && <p style={{ color: "var(--muted)", fontSize: 13 }}>{syncMsg}</p>}
      {repo.pushBlockedReason && (
        <div className="locked-note">
          <strong>You can't push here.</strong> {repo.pushBlockedReason}
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>
          Files {status.currentBranch && <span style={{ color: "var(--muted)", fontWeight: "normal" }}>@ {status.currentBranch}</span>}
        </h3>

        {treeError && <p style={{ color: "var(--danger)" }}>{treeError}</p>}
        {!treeError && tree.length === 0 && deleted.length === 0 && <p>No files on this branch yet.</p>}
        {tree.map((entry) => {
          const href = `/repos/${repo.id}/local?path=${encodeURIComponent(entry.path)}`;
          const change = changeByPath.get(entry.path);
          return (
            <div className="repo-row" key={entry.path}>
              <div>
                <Link to={href} className="mono">
                  {entry.path}
                </Link>
                {change && <span className={`change-tag ${change}`} style={{ marginLeft: 8 }}>{change}</span>}
                <div style={{ color: "var(--muted)", fontSize: 12 }}>
                  {formatBytes(entry.size)}
                  {entry.mtimeMs > 0 && <> · {new Date(entry.mtimeMs).toLocaleString()}</>}
                </div>
              </div>
              <Link to={href}>
                <button>Open</button>
              </Link>
            </div>
          );
        })}
        {deleted.map((c) => (
          <div className="repo-row" key={c.path}>
            <div>
              <span className="mono" style={{ textDecoration: "line-through", opacity: 0.7 }}>
                {c.path}
              </span>
              <span className="change-tag deleted" style={{ marginLeft: 8 }}>deleted</span>
              <div style={{ color: "var(--muted)", fontSize: 12 }}>Commit the deletion from any file's Commit button.</div>
            </div>
          </div>
        ))}
        {changes.length > 0 && (
          <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>
            {changes.length} uncommitted change{changes.length === 1 ? "" : "s"}. Open a file to commit it, then push from
            its last-commit bar.
          </p>
        )}
      </div>
    </div>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line under the toolbar saying how the folder differs from the
 * server, so it's clear when Sync (or Push) has something to do. */
function SyncStatus({
  check,
  diff,
  current,
  branchWaits,
}: {
  check: "checking" | "done" | "failed";
  diff: RemoteComparison | null;
  current: string | null;
  /** Say that Create branch is off until Sync (when that's the reason). */
  branchWaits: boolean;
}) {
  if (check === "checking") return <p className="sync-status">Checking the server for changes…</p>;
  if (check === "failed" || !diff) {
    return <p className="sync-status">Couldn't reach the server to compare. Sync to try again.</p>;
  }
  const items: React.ReactNode[] = [];
  // The current branch first: it's the one being worked on.
  const differing = [...diff.differing].sort((a, b) => (a.name === current ? -1 : b.name === current ? 1 : 0));
  for (const d of differing) {
    const name = <span className="mono">{d.name}</span>;
    if (d.behind && d.ahead) {
      items.push(
        <>
          {name} has changed on both sides: {plural(d.behind, "commit")} on the server, {plural(d.ahead, "commit")} here
        </>
      );
    } else if (d.behind) {
      items.push(
        <>
          {name} is {plural(d.behind, "commit")} behind the server
        </>
      );
    } else {
      items.push(
        <>
          {name} has {plural(d.ahead, "commit")} not pushed
        </>
      );
    }
  }
  if (diff.newOnServer.length) {
    items.push(
      <>
        new on the server: <span className="mono">{diff.newOnServer.join(", ")}</span>
      </>
    );
  }
  if (diff.notOnServer.length) {
    items.push(
      <>
        not on the server: <span className="mono">{diff.notOnServer.join(", ")}</span> (never pushed, or deleted there)
      </>
    );
  }
  if (!items.length) return <p className="sync-status in-sync">✓ Your folder matches the server.</p>;
  const serverAhead = diff.newOnServer.length > 0 || diff.differing.some((d) => d.behind > 0);
  return (
    <div className="sync-status differs">
      <strong>
        {serverAhead
          ? "⬇ The server has changes your folder doesn't. Click Sync to bring them in:"
          : "Your folder differs from the server:"}
      </strong>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
      {serverAhead && branchWaits && (
        <p style={{ margin: "6px 0 0" }}>
          Create branch is off until you Sync, so new branches start from the latest version of the contract.
        </p>
      )}
    </div>
  );
}
