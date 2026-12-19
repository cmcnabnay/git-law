import { useEffect, useMemo, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { formatBytes } from "../format.js";

/**
 * Shows any file that isn't a Word document: images, PDFs, audio and video
 * in the browser's own viewers; markdown rendered; anything else as text
 * with line numbers, or a "binary file" note when it isn't text. Used by
 * the Remote tab's file page (loading from the server) and the Local tab
 * (bytes read from the linked folder). Word files have their own previews.
 */

export type FileKind = "word" | "image" | "pdf" | "audio" | "video" | "markdown" | "text";

const EXTENSIONS: Record<string, { kind: FileKind; mime?: string }> = {
  docx: { kind: "word" },
  doc: { kind: "word" },
  png: { kind: "image", mime: "image/png" },
  jpg: { kind: "image", mime: "image/jpeg" },
  jpeg: { kind: "image", mime: "image/jpeg" },
  gif: { kind: "image", mime: "image/gif" },
  webp: { kind: "image", mime: "image/webp" },
  avif: { kind: "image", mime: "image/avif" },
  bmp: { kind: "image", mime: "image/bmp" },
  ico: { kind: "image", mime: "image/x-icon" },
  svg: { kind: "image", mime: "image/svg+xml" },
  pdf: { kind: "pdf", mime: "application/pdf" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  wav: { kind: "audio", mime: "audio/wav" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  mp4: { kind: "video", mime: "video/mp4" },
  webm: { kind: "video", mime: "video/webm" },
  mov: { kind: "video", mime: "video/quicktime" },
  md: { kind: "markdown" },
  markdown: { kind: "markdown" },
};

function extensionOf(path: string): string {
  const name = path.toLowerCase().split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

/** Anything unlisted is treated as "text": it's shown as text if it
 * decodes as text, or as a binary file if it doesn't. */
export function fileKind(path: string): FileKind {
  return EXTENSIONS[extensionOf(path)]?.kind ?? "text";
}

/** Larger text files are cut off here rather than freezing the page. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export type TextState =
  | { status: "text"; text: string; truncated: boolean; size: number }
  | { status: "binary"; size: number };

/** Text only if there are no NUL bytes and it's valid UTF-8, which is
 * roughly how git itself tells text from binary. */
export function decodeText(bytes: Uint8Array): TextState {
  const size = bytes.length;
  const sample = bytes.subarray(0, MAX_TEXT_BYTES);
  if (sample.subarray(0, 8000).includes(0)) return { status: "binary", size };
  const truncated = size > MAX_TEXT_BYTES;
  try {
    // A cut-off sample may end mid-character, so only a whole file is
    // decoded strictly.
    return { status: "text", text: new TextDecoder("utf-8", { fatal: !truncated }).decode(sample), truncated, size };
  } catch {
    return { status: "binary", size };
  }
}

/** "5 lines (4 loc)": every line, and the ones that aren't blank, as
 * GitHub counts them. */
export function lineCounts(text: string): { lines: number; loc: number } {
  const all = text.split(/\r?\n/);
  if (all.length > 1 && all[all.length - 1] === "") all.pop();
  return { lines: all.length, loc: all.filter((l) => l.trim() !== "").length };
}

function TextView({ text }: { text: string }) {
  const lines = useMemo(() => {
    const all = text.split(/\r?\n/);
    if (all.length > 1 && all[all.length - 1] === "") all.pop();
    return all;
  }, [text]);
  return (
    <div className="code-view">
      <table>
        <tbody>
          {lines.map((line, i) => (
            <tr key={i}>
              <td className="line-number">{i + 1}</td>
              <td className="line-text">{line || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MarkdownView({ text }: { text: string }) {
  // Sanitized: anyone can push a README, so it must not be able to run
  // scripts or inject forms into the page.
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false }) as string), [text]);
  return <div className="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />;
}

export type FileSource = { url: string } | { bytes: Uint8Array };

/** `view` picks between a rendered preview and the plain source, for files
 * that have both (markdown); everything else shows the one way it can. */
export function FileViewer({
  path,
  source,
  view = "preview",
}: {
  path: string;
  source: FileSource;
  view?: "preview" | "code";
}) {
  // Effects follow the URL or byte array itself, not the wrapper object, so
  // a caller passing a fresh `{ bytes }` each render doesn't reload forever.
  const url = "url" in source ? source.url : null;
  const bytes = "bytes" in source ? source.bytes : null;
  const kind = fileKind(path);
  const fileName = path.split("/").pop() ?? path;
  const [textState, setTextState] = useState<TextState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);

  const isMedia = kind === "image" || kind === "pdf" || kind === "audio" || kind === "video";

  // Media plays from a URL: the server's, or one made from the local bytes.
  useEffect(() => {
    setError(null);
    if (!isMedia) return setMediaUrl(null);
    if (url !== null) return setMediaUrl(url);
    if (!bytes) return;
    const mime = EXTENSIONS[extensionOf(path)]?.mime ?? "application/octet-stream";
    const objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
    setMediaUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [path, url, bytes, isMedia]);

  useEffect(() => {
    setTextState(null);
    if (isMedia || kind === "word") return;
    if (bytes) {
      setTextState(decodeText(bytes));
      return;
    }
    if (url === null) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(url)
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error ?? `Request failed: ${res.status}`);
        }
        return new Uint8Array(await res.arrayBuffer());
      })
      .then((bytes) => !cancelled && setTextState(decodeText(bytes)))
      .catch((e) => !cancelled && setError(e.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [path, url, bytes, isMedia, kind]);

  if (loading) return <p>Loading preview...</p>;
  if (error) {
    return (
      <div>
        <p style={{ color: "var(--danger)" }}>Couldn't render a preview: {error}</p>
        <p style={{ color: "var(--muted)", fontSize: 13 }}>Use Download to open it instead.</p>
      </div>
    );
  }

  if (isMedia && mediaUrl) {
    if (kind === "image") {
      return (
        <div className="media-view">
          <img src={mediaUrl} alt={fileName} onError={() => setError("the image couldn't be displayed")} />
        </div>
      );
    }
    if (kind === "pdf") {
      return (
        <div>
          <iframe className="pdf-view" src={mediaUrl} title={fileName} />
          <p style={{ fontSize: 13, marginBottom: 0 }}>
            <a href={mediaUrl} target="_blank" rel="noreferrer">
              Open the PDF in a new tab
            </a>
          </p>
        </div>
      );
    }
    if (kind === "audio") {
      return (
        <audio controls src={mediaUrl} style={{ width: "100%" }}>
          Your browser can't play this audio file.
        </audio>
      );
    }
    return (
      <div className="media-view">
        <video controls src={mediaUrl}>
          Your browser can't play this video file.
        </video>
      </div>
    );
  }

  if (textState?.status === "binary") {
    return (
      <p className="file-note">
        This is a binary file ({formatBytes(textState.size)}), so it can't be shown as text. Use Download to open it
        in the program it belongs to.
      </p>
    );
  }

  if (textState?.status === "text") {
    return (
      <div>
        {textState.truncated && (
          <p className="file-note">
            Only the first {formatBytes(MAX_TEXT_BYTES)} of this {formatBytes(textState.size)} file is shown. Download it
            for the rest.
          </p>
        )}
        {kind === "markdown" && view === "preview" ? <MarkdownView text={textState.text} /> : <TextView text={textState.text} />}
      </div>
    );
  }

  return null;
}
