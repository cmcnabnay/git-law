import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { formatBytes } from "../format.js";
import { FileViewer, decodeText, fileKind, lineCounts } from "./FileViewer.js";
import { WordDocumentView } from "./WordDocumentView.js";
import { isPreviewableDocument } from "../local/docxPreview.js";

/**
 * A file shown the way GitHub shows one: a bordered box whose header bar
 * holds the view tabs (Preview / Code), a line or page count and size, and
 * Raw / Copy / Download, plus Edit and any page-specific action. Used by
 * both the Remote file page and the Local file page.
 */

// ---- Icons (simple 16px strokes, drawn for this app) ----

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
export const CopyIcon = () => (
  <Icon>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
  </Icon>
);
export const CheckIcon = () => (
  <Icon>
    <path d="M3 8.5l3 3 7-7" />
  </Icon>
);
export const DownloadIcon = () => (
  <Icon>
    <path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 11v1.5A1.5 1.5 0 0 0 4 14h8a1.5 1.5 0 0 0 1.5-1.5V11" />
  </Icon>
);
export const PencilIcon = () => (
  <Icon>
    <path d="M11 2.5l2.5 2.5L6 12.5 2.5 13.5 3.5 10z" />
    <path d="M9.5 4l2.5 2.5" />
  </Icon>
);
export const BranchIcon = () => (
  <Icon>
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <circle cx="11.5" cy="5" r="1.5" />
    <path d="M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5" />
  </Icon>
);

// ---- Breadcrumb row above the box ----

export function FileBreadcrumb({
  branch,
  repoName,
  repoHref,
  path,
  tag,
}: {
  branch: string | null;
  repoName: string;
  repoHref: string;
  path: string;
  tag?: ReactNode;
}) {
  const parts = path.split("/");
  const name = parts.pop();
  return (
    <div className="file-breadcrumb">
      <span className="branch-pill" title="Branch">
        <BranchIcon /> {branch ?? "(no branch)"}
      </span>
      <span className="file-crumbs">
        <Link to={repoHref}>{repoName}</Link>
        {parts.map((dir, i) => (
          <span key={i}>
            <span className="crumb-sep">/</span>
            {dir}
          </span>
        ))}
        <span className="crumb-sep">/</span>
        <strong>{name}</strong>
      </span>
      {tag}
    </div>
  );
}

// ---- The box ----

export interface FileEditing {
  /** Whether this file can be edited here at all. */
  available: boolean;
  active: boolean;
  onStart: () => void;
  onStop: () => void;
  /** The editor, shown in the box while editing. */
  body: ReactNode;
}

const RAW_TEXT = "text/plain;charset=utf-8";
// Media the browser shows without running anything from the file. SVG is
// left out on purpose: opened as its own page it could run scripts.
const RAW_MEDIA: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", bmp: "image/bmp", pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav",
  ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};

function download(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function FileDisplay({
  path,
  bytes,
  error,
  editing,
  actions,
  override,
}: {
  path: string;
  /** null while loading. */
  bytes: Uint8Array | null;
  error?: string | null;
  editing?: FileEditing;
  /** Extra buttons at the right end of the header (e.g. Add & Commit). */
  actions?: ReactNode;
  /** Shown instead of the usual viewer (e.g. a legacy .doc's text). */
  override?: ReactNode;
}) {
  const kind = fileKind(path);
  const isDocx = isPreviewableDocument(path);
  const fileName = path.split("/").pop() || path;
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const [view, setView] = useState<"preview" | "code">(kind === "markdown" ? "preview" : "code");
  const [pages, setPages] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setView(kind === "markdown" ? "preview" : "code");
    setPages(null);
  }, [path, kind]);

  const text = useMemo(() => {
    if (!bytes || kind === "word" || RAW_MEDIA[ext]) return null;
    const t = decodeText(bytes);
    return t.status === "text" && !t.truncated ? t.text : null;
  }, [bytes, kind, ext]);

  const counts = text !== null ? lineCounts(text) : null;
  const size = bytes ? formatBytes(bytes.length) : "";
  const meta = !bytes
    ? ""
    : counts
      ? `${counts.lines} line${counts.lines === 1 ? "" : "s"} (${counts.loc} loc) · ${size}`
      : isDocx && pages
        ? `${pages} page${pages === 1 ? "" : "s"} · ${size}`
        : size;

  const editingNow = !!editing?.active;
  const previewLabel = kind === "markdown" || kind === "text" ? (kind === "markdown" ? "Preview" : "Code") : "Preview";
  const tabs: { id: string; label: string; active: boolean; onClick?: () => void }[] = editingNow
    ? [
        { id: "view", label: previewLabel, active: false, onClick: editing!.onStop },
        { id: "edit", label: "Edit", active: true },
      ]
    : kind === "markdown"
      ? [
          { id: "preview", label: "Preview", active: view === "preview", onClick: () => setView("preview") },
          { id: "code", label: "Code", active: view === "code", onClick: () => setView("code") },
        ]
      : [{ id: "only", label: previewLabel, active: true }];

  function openRaw() {
    if (!bytes) return;
    if (kind === "word" || (text === null && !RAW_MEDIA[ext])) return download(bytes, fileName);
    const type = RAW_MEDIA[ext] ?? RAW_TEXT;
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function copyText() {
    if (text === null) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  const bodyClass = editingNow
    ? `file-frame-body ${isDocx ? "is-word" : "is-edit"}`
    : `file-frame-body ${isDocx ? "is-word" : kind === "markdown" && view === "preview" ? "is-markdown" : kind === "text" || kind === "markdown" ? "is-code" : "is-media"}`;

  return (
    <div className="file-frame">
      <div className="file-frame-header">
        <div className="segmented">
          {tabs.map((t) => (
            <button key={t.id} className={t.active ? "active" : ""} onClick={t.onClick} disabled={!t.onClick && !t.active}>
              {t.label}
            </button>
          ))}
        </div>
        <span className="file-meta">{meta}</span>
        <span style={{ flex: 1 }} />
        <div className="btn-group">
          <button onClick={openRaw} disabled={!bytes} title={kind === "word" ? "Download the raw file" : "View raw"}>
            Raw
          </button>
          {text !== null && (
            <button className="icon-btn" onClick={copyText} title="Copy raw content" aria-label="Copy raw content">
              {copied ? <CheckIcon /> : <CopyIcon />}
            </button>
          )}
          <button className="icon-btn" onClick={() => bytes && download(bytes, fileName)} disabled={!bytes}
            title="Download raw file" aria-label="Download raw file">
            <DownloadIcon />
          </button>
        </div>
        {editing?.available && !editingNow && (
          <button className="icon-btn solo" onClick={editing.onStart} title="Edit this file" aria-label="Edit this file">
            <PencilIcon />
          </button>
        )}
        {actions}
      </div>

      <div className={bodyClass}>
        {error && <p className="file-note" style={{ color: "var(--danger)" }}>{error}</p>}
        {!error && !bytes && !override && <p className="file-note">Loading…</p>}
        {editingNow
          ? editing!.body
          : override ??
            (bytes &&
              (isDocx ? (
                <WordDocumentView bytes={bytes} onRendered={setPages} />
              ) : kind === "word" ? (
                <p className="file-note">
                  Legacy <code>.doc</code> files can't be shown here. Download it to open it in Word.
                </p>
              ) : (
                <FileViewer path={path} source={{ bytes }} view={view} />
              )))}
      </div>
    </div>
  );
}
