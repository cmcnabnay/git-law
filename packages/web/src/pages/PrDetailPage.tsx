import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, type PrDetail, type Repo } from "../api/client.js";
import { RedlineDiffView } from "../components/RedlineDiffView.js";
import { PrStatusBadge } from "../components/PrStatusBadge.js";
import { SignPanel } from "../components/SignPanel.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { useAuth } from "../context/auth.js";
import { FsaFs, fsaRepo } from "../local/fsaFs.js";
import { loadDirHandle, queryReadWritePermission, requestReadWritePermission } from "../local/handleStore.js";
import { createBranchFromPrBranch } from "../local/localGit.js";
import { isPreviewableDocument } from "../local/docxPreview.js";

const EVENT_LABEL: Record<string, string> = {
  created: "opened this pull request",
  pushed: "pushed a new commit",
  approved: "approved",
  rejected: "requested changes",
  merged: "merged",
  closed: "closed this pull request (branch deleted)",
  comment: "commented",
  signed: "signed on",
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

  const [newBranch, setNewBranch] = useState("");
  const [branchError, setBranchError] = useState<string | null>(null);
  const [createdBranch, setCreatedBranch] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);

  function load() {
    if (!repoId || !prId) return;
    Promise.all([api.getRepo(repoId), api.getPr(repoId, prId)])
      .then(([r, d]) => {
        setRepo(r);
        setDetail(d);
      })
      .catch((e) => setError(e.message));
  }

  useEffect(load, [repoId, prId, user?.id]);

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

  /** Rejects the PR and, when a branch name is given, makes that branch in
   * the reviewer's local folder: Sync, switch to the PR's branch, branch
   * from it. The folder is checked before rejecting, so a missing link
   * doesn't leave the PR rejected without the branch. */
  async function handleReject() {
    if (!repoId || !prId || !rejectComment.trim() || !repo || !detail) return;
    const name = newBranch.trim();
    setBusy(true);
    setError(null);
    setBranchError(null);
    setCreatedBranch(null);
    try {
      let handle: FileSystemDirectoryHandle | undefined;
      if (name) {
        if (!user) throw new Error("Sign in first.");
        handle = (await loadDirHandle(user.id, repo.id)) ?? undefined;
        if (!handle) throw new Error("Link a local folder in the Local tab first, or leave the branch name empty.");
        if ((await queryReadWritePermission(handle)) !== "granted" && (await requestReadWritePermission(handle)) !== "granted") {
          throw new Error("Access to your local folder wasn't granted.");
        }
      }
      await api.rejectPr(repoId, prId, rejectComment.trim());
      setRejectComment("");
      setShowRejectBox(false);
      if (name && handle && user) {
        try {
          await api.recordRevisionOrigin(repo.id, prId, name);
          await createBranchFromPrBranch(new FsaFs(handle, fsaRepo(repo, user.id)), detail.pr.branch, name, user.display_name);
          setCreatedBranch(name);
          setNewBranch("");
        } catch (err: any) {
          setBranchError(`Rejected, but the branch wasn't created: ${err.message}`);
        }
      }
      load();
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
  // The documents that can be signed here: .docx files this PR leaves in place.
  const signable = diffs.filter((d) => d.newHtml !== null && isPreviewableDocument(d.path)).map((d) => d.path);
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
      <PrStatusBadge pr={pr} />{" "}
      <span style={{ color: "var(--muted)", fontSize: 13 }}>
        opened by {pr.author ? `${pr.author.display_name} (${pr.author.username})` : (pr.author_email ?? "unknown")}
        {pr.reviewers && <> · decided by {pr.reviewers}</>}
      </span>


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
            <button className="primary" disabled={busy || signing} onClick={handleApprove}>
              Approve &amp; merge
            </button>
            {!detail.signature && (
              <button
                disabled={busy || signing || signable.length === 0}
                title={signable.length === 0 ? "This pull request has no .docx document to sign." : undefined}
                onClick={() => {
                  setShowRejectBox(false);
                  setSigning(true);
                }}
              >
                Sign
              </button>
            )}
            <button className="danger" disabled={busy || signing} onClick={() => setShowRejectBox((v) => !v)}>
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
              <input
                value={newBranch}
                onChange={(e) => setNewBranch(e.target.value)}
                placeholder={`New branch from ${pr.branch} (optional)`}
                style={{ marginTop: 8 }}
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

      {signing && detail.signBranch && (
        <SignPanel
          repoId={repo.id}
          pr={pr}
          branch={detail.signBranch}
          paths={signable}
          onClose={() => setSigning(false)}
          onPushed={(signaturePrId) => {
            setSigning(false);
            setDetail(null);
            navigate(`/repos/${repo.id}/prs/${signaturePrId}`);
          }}
        />
      )}

      {detail.signature && (
        <p className="notice">
          Signed on <span className="mono">{detail.signature.branch}</span>.{" "}
          <Link to={`/repos/${repo.id}/prs/${detail.signature.id}`}>Open the signed version</Link>
        </p>
      )}

      {createdBranch && (
        <p style={{ color: "var(--success)", fontSize: 13 }}>
          Switched to <span className="mono">{createdBranch}</span>.{" "}
          <Link to={`/repos/${repo.id}?tab=local`}>Open the Local tab</Link>
        </p>
      )}
      {branchError && <p style={{ color: "var(--danger)", fontSize: 13 }}>{branchError}</p>}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Activity</h3>
        {events.map((ev) => (
          <div className="event" key={ev.id}>
            <div>
              <strong>{ev.actor_email ?? "unknown"}</strong> {EVENT_LABEL[ev.type] ?? ev.type}
              {ev.comment ? (ev.type === "signed" ? ` ${ev.comment}` : `: "${ev.comment}"`) : ""}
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
