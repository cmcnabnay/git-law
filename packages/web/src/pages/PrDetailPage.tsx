import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, type PrDetail, type Repo } from "../api/client.js";
import { FsaFs, fsaRepo } from "../local/fsaFs.js";
import { loadDirHandle, queryReadWritePermission, requestReadWritePermission } from "../local/handleStore.js";
import { createBranchFromCommit } from "../local/localGit.js";
import { RedlineDiffView } from "../components/RedlineDiffView.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { useAuth } from "../context/auth.js";

const EVENT_LABEL: Record<string, string> = {
  created: "opened this pull request",
  pushed: "pushed a new commit",
  approved: "approved",
  rejected: "requested changes",
  merged: "merged",
  closed: "closed this pull request (branch deleted)",
  comment: "commented",
};

export function PrDetailPage() {
  const { repoId, prId } = useParams<{ repoId: string; prId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const [repo, setRepo] = useState<Repo | null>(null);
  const [detail, setDetail] = useState<PrDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [view, setView] = useState<"redline" | "formatted">("redline");
  const [rejectComment, setRejectComment] = useState("");
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [comment, setComment] = useState("");
  // A branch picked to compare with as it is now; null for the default:
  // the version of the base branch this PR was made from.
  const [compareTo, setCompareTo] = useState<string | null>(null);
  const [revisionBranch, setRevisionBranch] = useState("");
  const [createdBranch, setCreatedBranch] = useState<string | null>(null);
  // What syncing the folder did on the way, e.g. "Pulled … into master."
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [revisionError, setRevisionError] = useState<string | null>(null);
  // No local folder linked for this account: point to the Local tab.
  const [noFolder, setNoFolder] = useState(false);

  function load(compareOverride?: string) {
    if (!repoId || !prId) return;
    Promise.all([api.getRepo(repoId), api.getPr(repoId, prId, compareOverride)])
      .then(([r, d]) => {
        setRepo(r);
        setDetail(d);
        setCompareTo(compareOverride ?? null);
      })
      .catch((e) => setError(e.message));
  }

  useEffect(load, [repoId, prId, user?.id]);

  function handleCompareChange(branch: string) {
    setCompareTo(branch || null);
    load(branch || undefined);
  }

  async function handleApprove() {
    if (!repoId || !prId) return;
    setBusy(true);
    setError(null);
    try {
      await api.approvePr(repoId, prId);
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleReject() {
    if (!repoId || !prId || !rejectComment.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.rejectPr(repoId, prId, rejectComment.trim());
      setRejectComment("");
      setShowRejectBox(false);
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  /** Makes the branch in the user's linked local folder, off the PR's
   * latest commit, and switches to it; the server only records which PR it
   * revises. It reaches the server, as theirs, when they push it. */
  async function handleCreateRevisionBranch(e: React.FormEvent) {
    e.preventDefault();
    const name = revisionBranch.trim();
    if (!repoId || !prId || !name || !repo || !user || !detail) return;
    setBusy(true);
    setRevisionError(null);
    setNoFolder(false);
    setCreatedBranch(null);
    setSyncNote(null);
    try {
      const handle = await loadDirHandle(user.id, repo.id);
      if (!handle) {
        setNoFolder(true);
        return;
      }
      // Asking needs this click, so it's done before anything slow.
      if ((await queryReadWritePermission(handle)) !== "granted" && (await requestReadWritePermission(handle)) !== "granted") {
        throw new Error("Access to your local folder wasn't granted, so the branch couldn't be made.");
      }
      await api.recordRevisionOrigin(repoId, prId, name);
      const r = await createBranchFromCommit(
        new FsaFs(handle, fsaRepo(repo, user.id)),
        name,
        detail.pr.head_sha,
        user.display_name
      );
      const pulled = [...r.updated, ...r.merged, ...r.created];
      const leftAlone = [...r.diverged, ...r.conflicted, ...r.skippedDirty];
      setSyncNote(
        [
          pulled.length ? `Synced your folder first: brought in ${pulled.join(", ")}.` : "Synced your folder first: it already matched the server.",
          leftAlone.length
            ? `${leftAlone.join(", ")} changed both here and on the server, so ${leftAlone.length === 1 ? "it was" : "they were"} left alone; Sync from the Local tab to merge.`
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      );
      setCreatedBranch(name);
      setRevisionBranch("");
    } catch (e: any) {
      setRevisionError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleComment(e: React.FormEvent) {
    e.preventDefault();
    if (!repoId || !prId || !comment.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.addComment(repoId, prId, comment.trim());
      setComment("");
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeletePr() {
    if (!repoId || !prId || !detail) return;
    if (!window.confirm(`Permanently delete PR "${detail.pr.branch} → ${detail.pr.target_branch}"? This cannot be undone.`))
      return;
    setDeleting(true);
    try {
      await api.deletePr(repoId, prId);
      navigate(`/repos/${repoId}`);
    } catch (e: any) {
      setError(e.message);
      setDeleting(false);
    }
  }

  useSetRepoHeaderName(repo?.name ?? null);

  if (error && !detail) return <p style={{ color: "var(--danger)" }}>{error}</p>;
  if (!detail || !repo) return <p>Loading...</p>;

  const { pr, events, diffs } = detail;
  const signInHref = `/login?next=${encodeURIComponent(location.pathname)}`;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <h2>
          {pr.branch} <span style={{ color: "var(--muted)" }}>→ {pr.target_branch}</span>
        </h2>
        {repo.isOwner && (
          <button className="danger" onClick={handleDeletePr} disabled={deleting}>
            {deleting ? "Deleting…" : "Delete PR"}
          </button>
        )}
      </div>
      <span className={`badge ${pr.status}`}>{pr.status}</span>{" "}
      <span style={{ color: "var(--muted)", fontSize: 13 }}>
        opened by {pr.author ? `${pr.author.display_name} (${pr.author.username})` : (pr.author_email ?? "unknown")}
        {pr.reviewers && <> · decided by {pr.reviewers}</>}
      </span>

      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 20, marginBottom: 16 }}>
        <span>comparing against</span>
        <select
          value={compareTo ?? ""}
          onChange={(e) => handleCompareChange(e.target.value)}
          style={{ fontSize: 20, width: "auto", padding: "4px 8px" }}
        >
          <option value="">
            {pr.base_branch ?? pr.target_branch} {pr.status === "merged" ? "(when merged)" : "(as this PR found it)"}
          </option>
          {(repo.branches ?? []).map((b) => (
            <option key={b.name} value={b.name}>
              {b.name} (now)
            </option>
          ))}
        </select>
      </div>
      <p style={{ color: "var(--muted)", fontSize: 13, marginTop: -8 }}>
        {
          {
            branched: `Shows only what this pull request changes: compared with ${detail.compareBranch} as it was when the branch was made from it (${detail.compareSha.slice(0, 7)}). Changes merged into ${detail.compareBranch} since then aren't counted.`,
            merged: `Shows what this pull request changed: compared with ${detail.compareBranch} as it was just before this was merged (${detail.compareSha.slice(0, 7)}).`,
            created: `Compared with ${detail.compareBranch} as it was when this pull request opened (${detail.compareSha.slice(0, 7)}).`,
            now: `Compared directly with ${detail.compareBranch} as it is now, so anything changed there since this branch was made shows up as a difference too.`,
          }[detail.compareAsOf]
        }
      </p>

      {diffs.length === 0 && <p>No .docx/.doc changes detected in this pull request.</p>}

      {diffs.map((diff) => (
        <div className="card" key={diff.path}>
          <div className="tabs">
            <button className={view === "redline" ? "active" : ""} onClick={() => setView("redline")}>
              Redline
            </button>
            <button className={view === "formatted" ? "active" : ""} onClick={() => setView("formatted")}>
              Formatted
            </button>
          </div>

          {view === "redline" ? (
            <RedlineDiffView diff={diff} />
          ) : (
            <div className="formatted-columns">
              <div className="formatted-view before">
                <h4>Before ({detail.compareBranch})</h4>
                <div dangerouslySetInnerHTML={{ __html: diff.oldHtml ?? "<p><em>(file did not exist)</em></p>" }} />
              </div>
              <div className="formatted-view after">
                <h4>After ({pr.branch})</h4>
                <div dangerouslySetInnerHTML={{ __html: diff.newHtml ?? "<p><em>(file removed)</em></p>" }} />
              </div>
            </div>
          )}

          <div style={{ marginTop: 12 }}>
            <a href={api.blobUrl(repo.id, detail.compareSha, diff.path)}>Download {detail.compareBranch} version</a>
            {" · "}
            <a href={api.blobUrl(repo.id, pr.head_sha, diff.path)}>Download {pr.branch} version</a>
          </div>
        </div>
      ))}

      {error && <p style={{ color: "var(--danger)" }}>{error}</p>}

      {pr.status === "open" && !pr.canReview && (
        <div className="card" style={{ color: "var(--muted)", fontSize: 14 }}>
          {pr.reviewNote ?? "You can't accept or reject this pull request."}
          {!user && (
            <>
              {" "}
              <Link to={signInHref}>Sign in</Link>
            </>
          )}
        </div>
      )}

      {pr.status === "open" && pr.canReview && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Review</h3>
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <button className="primary" disabled={busy} onClick={handleApprove}>
              Approve &amp; merge
            </button>
            <button className="danger" disabled={busy} onClick={() => setShowRejectBox((v) => !v)}>
              Reject
            </button>
          </div>
          {showRejectBox && (
            <div>
              <textarea
                rows={3}
                placeholder="Explain what needs to change..."
                value={rejectComment}
                onChange={(e) => setRejectComment(e.target.value)}
              />
              <div style={{ marginTop: 8 }}>
                <button className="danger" disabled={busy || !rejectComment.trim()} onClick={handleReject}>
                  Confirm reject
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {pr.status === "rejected" && user && (
        <form className="card" onSubmit={handleCreateRevisionBranch}>
          <h3 style={{ marginTop: 0 }}>Revise on a new branch</h3>
          <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 0 }}>
            Syncs your local folder with the server, then makes a new branch in it, off the latest version of{" "}
            <span className="mono">{pr.branch}</span>, and switches to it. Open a document from the Local tab and
            click the pencil to edit it against this pull request's redline. Nothing goes to the server until you
            push; pushing opens a pull request for the other side to decide.
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              value={revisionBranch}
              onChange={(e) => setRevisionBranch(e.target.value)}
              placeholder="New branch name"
              style={{ flex: 1 }}
            />
            <button
              className="primary"
              disabled={busy || !revisionBranch.trim() || !!repo.branchCreateBlockedReason}
              title={repo.branchCreateBlockedReason ?? undefined}
            >
              Create branch
            </button>
          </div>
          {createdBranch && (
            <p style={{ color: "var(--success)", fontSize: 13, marginBottom: 0 }}>
              Created <span className="mono">{createdBranch}</span> in your local folder from {pr.branch}, and switched
              to it. <Link to={`/repos/${repo.id}?tab=local`}>Open the Local tab</Link>.
            </p>
          )}
          {createdBranch && syncNote && (
            <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>{syncNote}</p>
          )}
          {noFolder && (
            <p style={{ fontSize: 13, marginBottom: 0 }}>
              You haven't linked a local folder to this repo yet.{" "}
              <Link to={`/repos/${repo.id}?tab=local`}>Link one in the Local tab</Link>, then come back.
            </p>
          )}
          {revisionError && <p style={{ color: "var(--danger)", fontSize: 13, marginBottom: 0 }}>{revisionError}</p>}
        </form>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Activity</h3>
        {events.map((ev) => (
          <div className="event" key={ev.id}>
            <div>
              <strong>{ev.actor_email ?? "unknown"}</strong> {EVENT_LABEL[ev.type] ?? ev.type}
              {ev.comment ? `: "${ev.comment}"` : ""}
            </div>
            <div className="meta">{ev.created_at}</div>
          </div>
        ))}
        {user ? (
          <form onSubmit={handleComment} style={{ marginTop: 12 }}>
            <textarea rows={2} placeholder="Add a comment..." value={comment} onChange={(e) => setComment(e.target.value)} />
            <div style={{ marginTop: 8 }}>
              <button disabled={busy || !comment.trim()}>Comment</button>
            </div>
          </form>
        ) : (
          user === null && (
            <p style={{ color: "var(--muted)", fontSize: 14, marginBottom: 0 }}>
              <Link to={signInHref}>Sign in</Link> to comment.
            </p>
          )
        )}
      </div>

      <p className="limitations">
        Note: the redline diff compares extracted text only — formatting changes (bold, styles) aren't
        shown as diff markup, though the Formatted tab shows each version's real formatting. Live editing in
        Word with tracked changes isn't supported yet; use the download links above to review a version
        manually in Word.
      </p>
    </div>
  );
}
