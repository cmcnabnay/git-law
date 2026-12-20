import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, type Repo, type PullRequest, type TreeEntry } from "../api/client.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { useAuth } from "../context/auth.js";
import { formatBytes, timeAgo } from "../format.js";
import { LocalPanel } from "../components/LocalPanel.js";
import { PartiesPanel } from "../components/PartiesPanel.js";
import { FsaFs, fsaRepo } from "../local/fsaFs.js";
import { saveDirHandle } from "../local/handleStore.js";
import { cloneRepo, syncFromRemote } from "../local/localGit.js";

type Tab = "local" | "remote" | "prs" | "parties" | "settings";

const FSA_SUPPORTED = typeof window !== "undefined" && "showDirectoryPicker" in window;

function StatusBadge({ status }: { status: PullRequest["status"] }) {
  return <span className={`badge ${status}`}>{status}</span>;
}

function FileRow({ repo, refName, entry }: { repo: Repo; refName: string; entry: TreeEntry }) {
  const blobHref = `/repos/${repo.id}/blob?ref=${encodeURIComponent(refName)}&path=${encodeURIComponent(entry.path)}`;

  return (
    <div className="repo-row">
      <div>
        <Link to={blobHref} className="mono">
          {entry.path}
        </Link>
        <div style={{ color: "var(--muted)", fontSize: 12 }}>
          {entry.lastCommitMessage || "—"}
          {entry.lastCommitDate && ` · ${timeAgo(entry.lastCommitDate)}`} · {formatBytes(entry.size)}
        </div>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <Link to={blobHref}>
          <button>View</button>
        </Link>
        <a href={api.blobUrl(repo.id, refName, entry.path)}>
          <button>Download</button>
        </a>
      </div>
    </div>
  );
}

function ClonePopover({ repo, onClose, onCloned }: { repo: Repo; onClose: () => void; onCloned: () => void }) {
  const { user } = useAuth();
  const [copied, setCopied] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  // Chrome refused to let the page create the clone's .git folder.
  const [gitBlocked, setGitBlocked] = useState(false);
  const cloneUrl = repo.cloneUrl;

  const otherBranches = (repo.branches ?? [])
    .map((b) => b.name)
    .filter((name) => name !== repo.default_branch);

  const cloneCommand = [
    `git clone ${cloneUrl} ${repo.name}`,
    `cd ${repo.name}`,
    ...otherBranches.map((name) => `git checkout ${name}`),
    ...(otherBranches.length > 0 ? [`git checkout ${repo.default_branch}`] : []),
  ].join("\n");

  function handleCopy() {
    navigator.clipboard.writeText(cloneCommand).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  async function handleCloneFromBrowser() {
    if (!user) return;
    setCloneError(null);
    let parent: FileSystemDirectoryHandle;
    try {
      parent = await window.showDirectoryPicker({ mode: "readwrite" });
    } catch (e: any) {
      if (e?.name !== "AbortError") setCloneError(e.message);
      return;
    }
    setCloning(true);
    setGitBlocked(false);
    // Whether the repo's folder is new: if the clone fails, a folder this
    // attempt made is taken away again rather than left behind half-made.
    const existed = await parent.getDirectoryHandle(repo.name).then(
      () => true,
      () => false
    );
    try {
      const sub = await parent.getDirectoryHandle(repo.name, { create: true });
      const fs = new FsaFs(sub, fsaRepo(repo, user.id));
      await cloneRepo(fs, cloneUrl);
      await syncFromRemote(fs); // local branch for every remote branch besides the default, same as the command-line version above
      await saveDirHandle(user.id, repo.id, sub);
      onCloned();
    } catch (e: any) {
      if (!existed) await parent.removeEntry(repo.name, { recursive: true }).catch(() => {});
      // Chrome doesn't let web pages create a .git folder (git runs what its
      // config and hooks say, so a page that could write them could run
      // programs on this computer). Nothing to work around: clone in a
      // terminal, then link the folder.
      if (e?.name === "SecurityError" && /\.git\b/.test(String(e?.message))) setGitBlocked(true);
      else setCloneError(e.message);
    } finally {
      setCloning(false);
    }
  }

  return (
    <>
      <div className="popover-backdrop" onClick={onClose} />
      <div className="popover clone-popover">
        <strong>Command line</strong>
        <div style={{ display: "flex", gap: 6, marginTop: 8, alignItems: "start" }}>
          <pre className="mono clone-cmd" style={{ margin: 0, flex: 1 }}>
            {cloneCommand}
          </pre>
          <button onClick={handleCopy}>{copied ? "Copied!" : "Copy"}</button>
        </div>
        <p style={{ color: "var(--muted)", fontSize: 12, marginBottom: 0, marginTop: 8 }}>
          Run this command in your terminal to clone the repo into a{" "}
          <span className="mono">{repo.name}</span> folder with every branch checked out locally.
        </p>

        {FSA_SUPPORTED && (
          <>
            <hr style={{ margin: "14px 0", border: "none", borderTop: "1px solid var(--border)" }} />
            <strong>Clone from browser</strong>
            <p style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>
              No terminal needed — pick a folder on this machine and it does the same thing: clones the repo into a{" "}
              <span className="mono">{repo.name}</span> subfolder there, checks out every branch, and links it in
              the Local tab. Newer versions of Chrome don't allow this; if yours doesn't, use the command above.
            </p>
            {user ? (
              <button onClick={handleCloneFromBrowser} disabled={cloning}>
                {cloning ? "Cloning…" : "Choose folder & clone"}
              </button>
            ) : (
              <p style={{ color: "var(--muted)", fontSize: 12, margin: 0 }}>
                Sign in to clone from the browser: the folder is linked to your account.
              </p>
            )}
            {cloneError && <p style={{ color: "var(--danger)", fontSize: 12 }}>{cloneError}</p>}
            {gitBlocked && (
              <div style={{ fontSize: 12, marginTop: 8 }}>
                <p style={{ color: "var(--danger)", margin: "0 0 6px" }}>
                  Chrome won't let websites create a <span className="mono">.git</span> folder, so the clone can't be
                  made from the browser. Nothing was left in the folder you picked.
                </p>
                <p style={{ color: "var(--muted)", margin: "0 0 8px" }}>
                  Run the command above in a terminal instead, then link the new{" "}
                  <span className="mono">{repo.name}</span> folder in the Local tab with Choose folder. Everything
                  else in the Local tab works on a clone made that way.
                </p>
                <button onClick={onCloned}>Open the Local tab</button>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function RepoDetailPage() {
  const { repoId } = useParams<{ repoId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [repo, setRepo] = useState<Repo | null>(null);
  const [prs, setPrs] = useState<PullRequest[]>([]);
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  // The tab lives in the URL (?tab=local) so a file page's Back link, or a
  // reload, lands on the same tab.
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const tab: Tab = tabParam === "local" || tabParam === "prs" || tabParam === "parties" || tabParam === "settings" ? tabParam : "remote";
  const setTab = (t: Tab) => setSearchParams(t === "remote" ? {} : { tab: t }, { replace: true });
  const [showClone, setShowClone] = useState(false);

  function load() {
    if (!repoId) return;
    Promise.all([api.getRepo(repoId), api.listPrs(repoId)])
      .then(([r, p]) => {
        setRepo(r);
        setPrs(p);
        setSelectedRef((current) => current ?? r.default_branch);
      })
      .catch((e) => setError(e.message));
  }

  useEffect(load, [repoId, user?.id]);

  // Settings belongs to the owner; anyone else who lands on it (e.g. after
  // signing out) goes back to the files.
  useEffect(() => {
    if (repo && !repo.isOwner && tab === "settings") setTab("remote");
  }, [repo, tab]);

  useEffect(() => {
    // No branches yet means nothing has ever been pushed — the ref this
    // would ask for (repo.default_branch) doesn't exist in the bare repo
    // yet, so skip the request instead of surfacing a raw git error.
    if (!repoId || !selectedRef || (repo && repo.branches?.length === 0)) return;
    setTreeError(null);
    api
      .getTree(repoId, selectedRef)
      .then(setTree)
      .catch((e) => setTreeError(e.message));
  }, [repoId, selectedRef, repo]);

  function handleDelete() {
    if (!repo) return;
    if (!window.confirm(`Permanently delete "${repo.name}" and all its history? This cannot be undone.`)) return;
    setDeleting(true);
    api
      .deleteRepo(repo.id)
      .then(() => navigate("/"))
      .catch((e) => {
        setError(e.message);
        setDeleting(false);
      });
  }

  useSetRepoHeaderName(repo?.name ?? null);

  if (error) return <p style={{ color: "var(--danger)" }}>{error}</p>;
  if (!repo) return <p>Loading...</p>;

  const branches = repo.branches ?? [];
  const currentBranch = branches.find((b) => b.name === (selectedRef ?? repo.default_branch));

  return (
    <div>
      <div className="tabs repo-tabs">
        <button className={tab === "remote" ? "active" : ""} onClick={() => setTab("remote")}>
          Remote
        </button>
        <button className={tab === "local" ? "active" : ""} onClick={() => setTab("local")}>
          Local
        </button>
        <button className={tab === "prs" ? "active" : ""} onClick={() => setTab("prs")}>
          Pull requests{prs.length > 0 ? ` (${prs.length})` : ""}
        </button>
        <button className={tab === "parties" ? "active" : ""} onClick={() => setTab("parties")}>
          Parties
        </button>
        {repo.isOwner && (
          <button className={tab === "settings" ? "active" : ""} onClick={() => setTab("settings")}>
            Settings
          </button>
        )}
        <span
          className={`status-pill${repo.sent_at ? " sent" : ""}`}
          title={
            repo.sent_at
              ? `${repo.default_branch} only changes through accepted pull requests.`
              : `Party A can still push to ${repo.default_branch}.`
          }
        >
          {repo.sent_at ? "Negotiating" : "Draft"}
        </span>
      </div>

      {tab === "parties" && <PartiesPanel repo={repo} onChange={(r) => setRepo((old) => ({ ...old, ...r }))} />}

      {tab === "local" && <LocalPanel repo={repo} />}

      {tab === "remote" && (
        <div>
          <div className="repo-toolbar">
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              {branches.length > 0 ? (
                <select value={selectedRef ?? repo.default_branch} onChange={(e) => setSelectedRef(e.target.value)}>
                  {branches.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                    </option>
                  ))}
                </select>
              ) : (
                <span style={{ color: "var(--muted)" }}>No branches yet</span>
              )}
              <span style={{ color: "var(--muted)", fontSize: 13 }}>
                {branches.length} branch{branches.length === 1 ? "" : "es"}
              </span>
            </div>
            <div style={{ position: "relative" }}>
              <button className="primary" onClick={() => setShowClone((v) => !v)}>
                Clone
              </button>
              {showClone && (
                <ClonePopover
                  repo={repo}
                  onClose={() => setShowClone(false)}
                  onCloned={() => {
                    setShowClone(false);
                    setTab("local");
                  }}
                />
              )}
            </div>
          </div>

          <div className="card">
            {branches.length === 0 && <p>Nothing pushed to this repo yet — clone it and push to see files here.</p>}
            {branches.length > 0 && treeError && <p style={{ color: "var(--danger)" }}>{treeError}</p>}
            {branches.length > 0 && !treeError && tree.length === 0 && <p>No files pushed to this branch yet.</p>}
            {currentBranch && tree.length > 0 && (
              <div
                className="repo-row"
                style={{ background: "var(--card-alt, rgba(127,127,127,0.08))", borderRadius: 6, padding: "8px 10px", marginBottom: 8 }}
              >
                <div>
                  <strong>{currentBranch.lastCommitAuthorEmail}</strong> <span>{currentBranch.lastCommitMessage}</span>
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--muted)", fontSize: 12 }}>
                  <span className="mono">{currentBranch.headSha.slice(0, 7)}</span>
                  <span>{timeAgo(currentBranch.lastCommitDate)}</span>
                </div>
              </div>
            )}
            {tree.map((entry) => (
              <FileRow key={entry.path} repo={repo} refName={selectedRef ?? repo.default_branch} entry={entry} />
            ))}
          </div>
        </div>
      )}

      {tab === "prs" && (
        <div className="card">
          {prs.length === 0 && <p>No pull requests yet — push a branch to the repo above to open one.</p>}
          {prs.map((pr) => (
            <div className="pr-row" key={pr.id}>
              <div>
                <Link to={`/repos/${repo.id}/prs/${pr.id}`}>
                  <strong>{pr.branch}</strong> → {pr.target_branch}
                </Link>
                <div style={{ color: "var(--muted)", fontSize: 13 }}>
                  by {pr.author_email ?? "unknown"}
                  {pr.base_branch && pr.base_branch !== pr.target_branch ? ` · vs ${pr.base_branch}` : ""}
                </div>
              </div>
              <StatusBadge status={pr.status} />
            </div>
          ))}
        </div>
      )}

      {tab === "settings" && repo.isOwner && (
        <div>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Repo name</h3>
            <input readOnly value={repo.name} />
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>Default branch</h3>
            <input readOnly value={repo.default_branch} />
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>Owner</h3>
            <input readOnly value={repo.owner ? `${repo.owner.display_name} (${repo.owner.username})` : ""} />
          </div>

          <div className="card danger-zone">
            <h3 style={{ marginTop: 0, color: "var(--danger)" }}>Danger zone</h3>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <div>
                <strong>Delete this repo</strong>
                <div style={{ color: "var(--muted)", fontSize: 13 }}>Permanently deletes the repo and all its history.</div>
              </div>
              <button className="danger" onClick={handleDelete} disabled={deleting}>
                {deleting ? "Deleting…" : "Delete repo"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
