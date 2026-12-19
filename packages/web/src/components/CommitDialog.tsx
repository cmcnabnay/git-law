import { useEffect, useRef, useState } from "react";
import type { ChangedFile } from "../local/localGit.js";

/**
 * The Add & Commit pop-up on a local file's page: a commit message, the
 * changed files to include (all of them ticked, like `git add -A`), and
 * Commit or Commit & Push. With nothing left to commit it offers just Push,
 * for commits made earlier that haven't been pushed yet.
 */
export function CommitDialog({
  branch,
  changes,
  currentPath,
  pushBlockedReason,
  hasUnpushed,
  busy,
  error,
  onCommit,
  onPush,
  onClose,
}: {
  branch: string;
  changes: ChangedFile[];
  currentPath: string;
  /** Why the server would refuse a push from here (signed out, or the
   * default branch for someone who isn't the owner or a collaborator), or
   * null when it wouldn't. Commit still works either way. */
  pushBlockedReason: string | null;
  hasUnpushed: boolean;
  busy: "commit" | "push" | null;
  error: string | null;
  onCommit: (message: string, paths: string[], push: boolean) => void;
  onPush: () => void;
  onClose: () => void;
}) {
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set(changes.map((c) => c.path)));
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  // The list can change while the dialog is open (e.g. after a commit with
  // some files left out): files not seen before start ticked, the rest keep
  // their choice.
  const seenRef = useRef<Set<string>>(new Set(changes.map((c) => c.path)));
  useEffect(() => {
    setSelected((prev) => {
      const next = new Set<string>();
      for (const c of changes) if (prev.has(c.path) || !seenRef.current.has(c.path)) next.add(c.path);
      return next;
    });
    seenRef.current = new Set(changes.map((c) => c.path));
  }, [changes]);

  const toggle = (path: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const paths = changes.filter((c) => selected.has(c.path)).map((c) => c.path);
  const canCommit = !busy && message.trim().length > 0 && paths.length > 0;
  const submit = (push: boolean) => canCommit && onCommit(message.trim(), paths, push);

  return (
    <>
      <div className="modal-backdrop" onClick={() => !busy && onClose()} />
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="commit-dialog-title">
        <h3 id="commit-dialog-title" style={{ marginTop: 0 }}>
          Add &amp; Commit to <span className="mono">{branch}</span>
        </h3>

        {changes.length === 0 ? (
          <p style={{ color: "var(--muted)", fontSize: 14 }}>
            No uncommitted changes on this branch.
            {hasUnpushed ? " It has commits that haven't been pushed yet." : " Everything is committed and pushed."}
          </p>
        ) : (
          <>
            <textarea
              ref={textRef}
              rows={3}
              placeholder="Describe what you changed"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(false);
              }}
            />
            <div className="commit-files">
              <div style={{ color: "var(--muted)", fontSize: 13, marginBottom: 4 }}>
                Files to include ({paths.length} of {changes.length})
              </div>
              {changes.map((c) => (
                <label key={c.path} className="commit-file">
                  <input type="checkbox" checked={selected.has(c.path)} onChange={() => toggle(c.path)} />
                  <span className={`change-tag ${c.change}`}>{c.change}</span>
                  <span className="mono">{c.path}</span>
                  {c.path === currentPath && <span style={{ color: "var(--muted)", fontSize: 12 }}>this file</span>}
                </label>
              ))}
            </div>
          </>
        )}

        {pushBlockedReason && <p style={{ color: "var(--muted)", fontSize: 13 }}>{pushBlockedReason}</p>}

        {error && <p style={{ color: "var(--danger)", fontSize: 14 }}>{error}</p>}

        <div className="modal-actions">
          <button onClick={onClose} disabled={!!busy}>
            {changes.length === 0 ? "Close" : "Cancel"}
          </button>
          {changes.length === 0 ? (
            <button className="primary" onClick={onPush} disabled={!!busy || !hasUnpushed || !!pushBlockedReason}>
              {busy === "push" ? "Pushing…" : `Push ${branch}`}
            </button>
          ) : (
            <>
              <button onClick={() => submit(false)} disabled={!canCommit}>
                {busy === "commit" ? "Committing…" : "Commit"}
              </button>
              <button className="primary" onClick={() => submit(true)} disabled={!canCommit || !!pushBlockedReason}>
                {busy === "push" ? "Pushing…" : busy === "commit" ? "Committing…" : "Commit & Push"}
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}
