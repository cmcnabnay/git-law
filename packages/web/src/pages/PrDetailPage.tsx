import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, type BranchInfo, type PrDetail, type Repo } from "../api/client.js";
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

/** "<branch>-2", or the next free "-N" if that's taken. */
function nextRevisionName(branch: string, existing: BranchInfo[]): string {
  const taken = new Set(existing.map((b) => b.name));
  let n = 2;
  while (taken.has(`${branch}-${n}`)) n++;
  return `${branch}-${n}`;
}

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
  const [compareTo, setCompareTo] = useState<string | null>(null);
  const [revisionBranch, setRevisionBranch] = useState("");
  const [createdBranch, setCreatedBranch] = useState<string | null>(null);

  function load(compareOverride?: string) {
    if (!repoId || !prId) return;
    Promise.all([api.getRepo(repoId), api.getPr(repoId, prId, compareOverride)])
      .then(([r, d]) => {
        setRepo(r);
        setDetail(d);
        setCompareTo(d.compareBranch);
        setRevisionBranch((current) => current || nextRevisionName(d.pr.branch, r.branches ?? []));
      })
      .catch((e) => setError(e.message));
  }

  useEffect(load, [repoId, prId, user?.id]);

  function handleCompareChange(branch: string) {
    setCompareTo(branch);
    load(branch);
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

  async function handleCreateRevisionBranch(e: React.FormEvent) {
    e.preventDefault();
    if (!repoId || !prId || !revisionBranch.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { branch } = await api.createRevisionBranch(repoId, prId, revisionBranch.trim());
      setCreatedBranch(branch);
      setRevisionBranch("");
      load(compareTo ?? undefined);
    } catch (e: any) {
      setError(e.message);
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
          value={compareTo ?? detail.compareBranch}
          onChange={(e) => handleCompareChange(e.target.value)}
          style={{ fontSize: 20, width: "auto", padding: "4px 8px" }}
        >
          {(repo.branches ?? []).map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}
            </option>
          ))}
        </select>
      </div>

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
            Branches off <span className="mono">{pr.branch}</span> as your own branch. In the Local tab, Sync and switch
            to the new branch, then open a document and click the pencil to edit it against this pull request's
            redline. Pushing it opens a pull request for the other side to decide.
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              value={revisionBranch}
              onChange={(e) => setRevisionBranch(e.target.value)}
              placeholder="New branch name"
              style={{ flex: 1 }}
            />
            <button className="primary" disabled={busy || !revisionBranch.trim()}>
              Create branch
            </button>
          </div>
          {createdBranch && (
            <p style={{ color: "var(--success)", fontSize: 13, marginBottom: 0 }}>
              Created <span className="mono">{createdBranch}</span> from {pr.branch}.
            </p>
          )}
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
