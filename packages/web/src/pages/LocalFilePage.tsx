import { useCallback, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, type PullRequest, type Repo } from "../api/client.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { timeAgo } from "../format.js";
import { useAuth } from "../context/auth.js";
import { FsaFs, fsaRepo } from "../local/fsaFs.js";
import { loadDirHandle, queryReadWritePermission, requestReadWritePermission } from "../local/handleStore.js";
import {
  addAndCommit,
  currentBranch,
  getChangedFiles,
  lastCommitForFile,
  unpushedCount,
  type FileCommit,
  pushBranch,
  type ChangedFile,
} from "../local/localGit.js";
import { docxBytesToHtml, isPreviewableDocument } from "../local/docxPreview.js";
import { fileKind } from "../components/FileViewer.js";
import { FileBreadcrumb, FileDisplay } from "../components/FileFrame.js";
import { CommitDialog } from "../components/CommitDialog.js";
import { RedlineEditor } from "../components/RedlineEditor.js";
// Deep imports: browser-safe modules only (see docxPreview.ts).
import { htmlToNumberedText } from "@gitlaw/core/src/diff/numberedText.js";
import { overlayLocalEdits, unchangedText, type EditableChange } from "@gitlaw/core/src/diff/editableRedline.js";
import { saveEditsToDocx, type EditorContent } from "@gitlaw/core/src/diff/docxPatch.js";

/**
 * One file from the linked local folder, on its own page: shown the way
 * its program would show it (a .docx as Word pages), with Edit (Save /
 * Discard write the file on disk, on the checked-out branch), Commit (a
 * pop-up for the commit message) and, on the last-commit bar, Push.
 */

type Access = "checking" | "signed-out" | "unlinked" | "needs-permission" | "ready";

/** Turns the server's push refusals into something actionable. */
function pushErrorMessage(err: any, branch: string): string {
  const message = String(err?.message ?? err);
  if (err?.data?.statusCode === 401 || /\b401\b/.test(message)) {
    return "Sign in to push: pushing needs a Git Law account.";
  }
  if (err?.code === "GitPushError" && /declined/i.test(message)) {
    return `Only the repo's owner and collaborators can push to ${branch}. Create a new branch from the Local tab, commit there and push it: it will open as a pull request.`;
  }
  return message;
}

function isTextFile(path: string, bytes: Uint8Array): boolean {
  const kind = fileKind(path);
  if (kind !== "text" && kind !== "markdown") return false;
  if (bytes.subarray(0, 8000).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function LocalFilePage() {
  const { repoId } = useParams<{ repoId: string }>();
  const [searchParams] = useSearchParams();
  const path = searchParams.get("path") ?? "";
  const { user } = useAuth();

  const [repo, setRepo] = useState<Repo | null>(null);
  const [access, setAccess] = useState<Access>("checking");
  const [handle, setHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [branch, setBranch] = useState<string | null>(null);
  const [changes, setChanges] = useState<ChangedFile[]>([]);
  const [unpushed, setUnpushed] = useState(0);
  const [lastCommit, setLastCommit] = useState<FileCommit | null>(null);
  const [pushing, setPushing] = useState(false);
  const [originPr, setOriginPr] = useState<PullRequest | null>(null);

  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [missing, setMissing] = useState(false);

  const [editing, setEditing] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorChanges, setEditorChanges] = useState<EditableChange[] | null>(null);
  const [editorLoading, setEditorLoading] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useSetRepoHeaderName(repo?.name ?? null);

  useEffect(() => {
    if (!repoId) return;
    api.getRepo(repoId).then(setRepo).catch((e) => setError(e.message));
  }, [repoId]);

  const userId = user?.id ?? null;
  const fsFor = useCallback((h: FileSystemDirectoryHandle) => new FsaFs(h, fsaRepo(repo!, userId!)), [repo, userId]);

  /** Re-reads the branch, what's changed, and this file's bytes. */
  const refresh = useCallback(
    async (h: FileSystemDirectoryHandle) => {
      if (!repo) return;
      const fs = fsFor(h);
      const b = await currentBranch(fs);
      setBranch(b);
      const [changed, ahead, last] = await Promise.all([
        getChangedFiles(fs),
        b ? unpushedCount(fs, b) : 0,
        b ? lastCommitForFile(fs, b, path) : null,
      ]);
      setChanges(changed);
      setUnpushed(ahead);
      setLastCommit(last);
      try {
        setBytes((await fs.promises.readFile(path)) as Uint8Array);
        setMissing(false);
      } catch (e: any) {
        if (e?.code === "ENOENT" || e?.name === "NotFoundError") {
          setBytes(null);
          setMissing(true);
        } else throw e;
      }
      return b;
    },
    [repo, path, fsFor]
  );

  // The linked folder belongs to the signed-in account (see handleStore).
  useEffect(() => {
    if (!repo || user === undefined) return;
    setHandle(null);
    if (!userId) return setAccess("signed-out");
    setAccess("checking");
    let cancelled = false;
    (async () => {
      const stored = await loadDirHandle(userId, repo.id);
      if (cancelled) return;
      if (!stored) return setAccess("unlinked");
      setHandle(stored);
      if ((await queryReadWritePermission(stored)) !== "granted") return setAccess("needs-permission");
      setAccess("ready");
    })().catch((e) => setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [repo, user, userId]);

  useEffect(() => {
    if (access !== "ready" || !handle || !repo) return;
    setEditing(false);
    setError(null);
    refresh(handle)
      .then(async (b) => {
        // The PR this branch revises, if any: Edit shows that PR's redline.
        const origin = b ? await api.getBranchOrigin(repo.id, b).catch(() => ({ pr: null })) : { pr: null };
        setOriginPr(origin.pr);
      })
      .catch((e) => setError(e.message));
  }, [access, handle, repo, path, refresh]);

  async function handleGrantAccess() {
    if (!handle) return;
    setError(null);
    try {
      if ((await requestReadWritePermission(handle)) === "granted") setAccess("ready");
      else setError("Access was not granted: this page can't read the file without it.");
    } catch (e: any) {
      setError(e.message);
    }
  }

  const kind = fileKind(path);
  const isDocx = isPreviewableDocument(path);
  const isText = bytes !== null && isTextFile(path, bytes);
  const canEdit = bytes !== null && (isDocx || isText);
  const fileChange = changes.find((c) => c.path === path)?.change ?? null;

  // Branches belong to the side that created them (see negotiation.ts on
  // the server): on the other side's branch this page is read-only. A
  // branch that isn't on the server yet is the user's own.
  const serverBranch = repo?.branches?.find((b) => b.name === branch);
  const lockedReason = serverBranch && !serverBranch.canEdit ? serverBranch.lockedReason ?? "This branch isn't yours to change." : null;

  const pushBlockedReason = !user
    ? "Sign in to push: pushing needs a Git Law account."
    : repo?.pushBlockedReason ?? lockedReason;

  /** The text Edit opens with: the PR's redline for this file (when the
   * branch revises a PR), or else the default branch's version, with what
   * the file on disk has changed since then shown as the user's edits. */
  async function startEditing() {
    if (!handle || !repo || !bytes) return;
    setNotice(null);
    setEditing(true);
    setEditorDirty(false);
    if (!isDocx) return;
    setEditorLoading(true);
    setEditorError(null);
    setEditorChanges(null);
    try {
      const [detail, head] = await Promise.all([
        originPr ? api.getPr(repo.id, originPr.id) : null,
        // 404s when the file doesn't exist in that version.
        api.getPreview(repo.id, originPr ? originPr.head_sha : repo.default_branch, path).catch(() => null),
      ]);
      const headText = head ? htmlToNumberedText(head.html) : "";
      const currentText = htmlToNumberedText(await docxBytesToHtml(bytes));
      const prChanges = detail?.diffs.find((d) => d.path === path)?.redline.changes ?? unchangedText(headText);
      const merged = overlayLocalEdits(prChanges, headText, currentText);
      if (!merged) throw new Error("The redline doesn't line up with its version of this file.");
      setEditorChanges(merged);
    } catch (e: any) {
      setEditorError(e.message);
    } finally {
      setEditorLoading(false);
    }
  }

  function stopEditing() {
    if (editorDirty) {
      setNotice("Save or discard your edits before closing the editor.");
      return;
    }
    setNotice(null);
    setEditing(false);
  }

  async function saveDocx(original: EditorContent, edited: EditorContent) {
    if (!handle) return;
    const fs = fsFor(handle);
    const current = (await fs.promises.readFile(path)) as Uint8Array;
    await fs.promises.writeFile(path, await saveEditsToDocx(current, original, edited));
    await refresh(handle);
  }

  async function saveText(text: string) {
    if (!handle) return;
    await fsFor(handle).promises.writeFile(path, new TextEncoder().encode(text));
    await refresh(handle);
  }

  function openDialog() {
    setDialogError(null);
    setNotice(editorDirty ? "You have unsaved edits: Save them first if you want them in this commit." : null);
    setDialogOpen(true);
  }

  async function handleCommit(message: string, paths: string[]) {
    if (!handle || !branch || lockedReason) return;
    setDialogError(null);
    setDialogBusy(true);
    try {
      await addAndCommit(fsFor(handle), message, user?.display_name, paths);
      await refresh(handle);
      setDialogOpen(false);
      setNotice(`Committed ${paths.length} file${paths.length === 1 ? "" : "s"} to ${branch}. Push it when you're ready.`);
    } catch (e: any) {
      setDialogError(e.message);
    } finally {
      setDialogBusy(false);
    }
  }

  async function handlePush() {
    if (!handle || !branch) return;
    setError(null);
    setNotice(null);
    setPushing(true);
    try {
      let pushed: boolean;
      try {
        pushed = await pushBranch(fsFor(handle), branch);
      } catch (err: any) {
        throw new Error(pushErrorMessage(err, branch));
      }
      await refresh(handle);
      // A newly pushed branch now exists on the server, as the user's own.
      api.getRepo(repo!.id).then(setRepo).catch(() => {});
      setNotice(pushed ? `Pushed ${branch}.` : `Nothing to push: ${branch} is already up to date on the server.`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPushing(false);
    }
  }

  if (!repoId || !path) return <p style={{ color: "var(--danger)" }}>Missing file path.</p>;

  const backHref = `/repos/${repoId}?tab=local`;
  const back = (
    <p>
      <Link to={backHref}>← Back to {repo?.name ?? "repo"} (Local)</Link>
    </p>
  );

  if (access === "checking" || !repo) {
    return (
      <div>
        {back}
        {error ? <p style={{ color: "var(--danger)" }}>{error}</p> : <p>Loading...</p>}
      </div>
    );
  }

  if (access === "signed-out") {
    const next = encodeURIComponent(`/repos/${repoId}/local?path=${encodeURIComponent(path)}`);
    return (
      <div>
        {back}
        <div className="card">
          <p style={{ marginTop: 0 }}>Sign in to open files from your local clone: the linked folder belongs to your account.</p>
          <Link to={`/login?next=${next}`}>
            <button className="primary">Sign in</button>
          </Link>
        </div>
      </div>
    );
  }

  if (access === "unlinked") {
    return (
      <div>
        {back}
        <div className="card">
          <p style={{ margin: 0 }}>
            You haven't linked a local folder to this repo in this browser. Link one from the{" "}
            <Link to={backHref}>Local tab</Link>.
          </p>
        </div>
      </div>
    );
  }

  if (access === "needs-permission") {
    return (
      <div>
        {back}
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Reconnect to {handle?.name}</h3>
          <p style={{ color: "var(--muted)", fontSize: 13 }}>Your browser needs you to confirm access to this folder again.</p>
          <button className="primary" onClick={handleGrantAccess}>
            Grant access
          </button>
          {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
        </div>
      </div>
    );
  }

  const statusTag = fileChange ? (
    <span className={`change-tag ${fileChange}`}>{fileChange === "added" ? "new, uncommitted" : `${fileChange}, uncommitted`}</span>
  ) : null;

  const editorBody = !bytes ? null : isDocx ? (
    <div className="word-edit">
      {originPr && (
        <p style={{ fontSize: 13, marginTop: 0 }}>
          Editing against pull request #{originPr.id} ({originPr.branch} →{" "}
          {originPr.base_branch ?? originPr.target_branch}): accept or reject its changes, or type your own.
        </p>
      )}
      {editorLoading && <p>Opening the editor…</p>}
      {editorError && <p>Couldn't open the editor: {editorError}</p>}
      {editorChanges && <RedlineEditor changes={editorChanges} onSave={saveDocx} onDirtyChange={setEditorDirty} page />}
      <p style={{ fontSize: 12, marginBottom: 0 }}>
        Save writes your edits into the file in your folder, keeping the document's formatting. Nothing is committed
        until you use Commit.
      </p>
    </div>
  ) : isText ? (
    <TextEditor key={path} initial={new TextDecoder().decode(bytes)} onSave={saveText} onDirtyChange={setEditorDirty} />
  ) : null;

  return (
    <div>
      <FileBreadcrumb
        branch={branch}
        repoName={repo.name}
        repoHref={backHref}
        path={path}
        tag={
          <span className="file-status">
            {statusTag}
            {!fileChange && changes.length > 0 && (
              <span>{changes.length} other uncommitted file{changes.length === 1 ? "" : "s"}</span>
            )}
          </span>
        }
      />

      {branch && (
        <LastCommitBar
          commit={lastCommit}
          unpushed={unpushed}
          pushing={pushing}
          pushBlockedReason={pushBlockedReason}
          onPush={handlePush}
        />
      )}

      {lockedReason && (
        <div className="locked-note">
          <strong>Read-only branch.</strong> {lockedReason} You can read it here but not edit, commit or push it.{" "}
          <Link to={backHref}>Create a branch from it in the Local tab</Link>.
        </div>
      )}

      {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      {notice && <p className="notice">{notice}</p>}

      {missing ? (
        <div className="card">
          <p style={{ margin: 0 }}>
            <span className="mono">{path}</span> isn't in the folder on this branch
            {fileChange === "deleted" ? " (it was deleted; Commit records the deletion)" : ""}.
          </p>
          <button className="primary" style={{ marginTop: 12 }} onClick={openDialog} disabled={!branch || !!lockedReason} title={lockedReason ?? undefined}>
            Commit
          </button>
        </div>
      ) : (
        <FileDisplay
          path={path}
          bytes={bytes}
          editing={{
            available: canEdit && !lockedReason,
            active: editing,
            onStart: startEditing,
            onStop: stopEditing,
            body: editorBody,
          }}
          actions={
            <button className="primary" onClick={openDialog} disabled={!branch || !!lockedReason} title={lockedReason ?? undefined}>
              Commit
            </button>
          }
        />
      )}

      {dialogOpen && branch && (
        <CommitDialog
          branch={branch}
          changes={changes}
          currentPath={path}
          busy={dialogBusy}
          error={dialogError}
          onCommit={handleCommit}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  );
}

/** A plain-text file in an editor pane with line numbers. Save writes it to
 * the folder; Discard goes back to what was last saved. */
function TextEditor({
  initial,
  onSave,
  onDirtyChange,
}: {
  initial: string;
  onSave: (text: string) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [text, setText] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const dirty = text !== saved;
  const lineCount = text.split("\n").length;

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      await onSave(text);
      setSaved(text);
      setMessage({ error: false, text: "Saved to the file on disk." });
    } catch (e: any) {
      setMessage({ error: true, text: e.message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="text-editor-wrap">
      <div className="redline-editor-toolbar">
        <span style={{ color: "var(--muted)", fontSize: 13 }}>
          {lineCount} line{lineCount === 1 ? "" : "s"}
          {dirty ? " · unsaved" : ""}
        </span>
        <span style={{ flex: 1 }} />
        <button onClick={() => setText(saved)} disabled={saving || !dirty}>
          Discard edits
        </button>
        <button className="primary" onClick={save} disabled={saving || !dirty}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
      {message && (
        <p style={{ color: message.error ? "var(--danger)" : "var(--success)", fontSize: 13, margin: "0 0 8px" }}>
          {message.text}
        </p>
      )}
      <div className="text-editor">
        <pre className="text-editor-gutter" aria-hidden="true">
          {Array.from({ length: lineCount }, (_, i) => i + 1).join("\n")}
        </pre>
        <textarea
          value={text}
          rows={lineCount + 1}
          spellCheck={false}
          wrap="off"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              if (dirty && !saving) save();
            }
          }}
        />
      </div>
    </div>
  );
}

/** The bar between the path and the file, as on GitHub: who last changed
 * this file on this branch, the commit message, its id and age — and here,
 * the Push button for commits the server doesn't have yet. */
function LastCommitBar({
  commit,
  unpushed,
  pushing,
  pushBlockedReason,
  onPush,
}: {
  commit: FileCommit | null;
  unpushed: number;
  pushing: boolean;
  pushBlockedReason: string | null;
  onPush: () => void;
}) {
  const nothingToPush = unpushed === 0;
  return (
    <div className="last-commit">
      {commit ? (
        <>
          <span className="avatar" aria-hidden="true">
            {(commit.authorName.trim()[0] ?? "?").toUpperCase()}
          </span>
          <strong>{commit.authorName}</strong>
          <span className="last-commit-message" title={commit.message}>
            {commit.message}
          </span>
          <span style={{ flex: 1 }} />
          {!commit.pushed && <span className="change-tag modified">not pushed</span>}
          <span className="last-commit-meta">
            <span className="mono-plain">{commit.oid.slice(0, 7)}</span> · {timeAgo(commit.date)}
          </span>
        </>
      ) : (
        <>
          <span className="last-commit-message">This file hasn't been committed on this branch yet.</span>
          <span style={{ flex: 1 }} />
        </>
      )}
      <button
        className={nothingToPush ? "" : "primary"}
        onClick={onPush}
        disabled={pushing || nothingToPush || !!pushBlockedReason}
        title={
          pushBlockedReason ??
          (nothingToPush ? "Nothing to push: the server has every commit on this branch." : undefined)
        }
      >
        {pushing ? "Pushing…" : nothingToPush ? "Push" : `Push ↑${unpushed}`}
      </button>
      {pushBlockedReason && !nothingToPush && <p className="last-commit-note">{pushBlockedReason}</p>}
    </div>
  );
}
