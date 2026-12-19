import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { api, type Repo } from "../api/client.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { formatBytes } from "../format.js";

type Kind = "word" | "image" | "pdf" | "audio" | "video" | "markdown" | "text";

const EXTENSION_KINDS: Record<string, Kind> = {
  docx: "word",
  doc: "word",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  bmp: "image",
  ico: "image",
  svg: "image",
  pdf: "pdf",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  m4a: "audio",
  mp4: "video",
  webm: "video",
  mov: "video",
  md: "markdown",
  markdown: "markdown",
};

/** Anything not listed above is fetched and shown as text if it decodes as
 * text, or as "binary file" if it doesn't. */
function kindFor(path: string): Kind {
  const ext = path.toLowerCase().split("/").pop()!.split(".").slice(1).pop() ?? "";
  return EXTENSION_KINDS[ext] ?? "text";
}

/** Larger text files are cut off here rather than freezing the page. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

type TextState =
  | { status: "text"; text: string; truncated: boolean; size: number }
  | { status: "binary"; size: number };

/** Treats the bytes as text only if they contain no NUL bytes and are valid
 * UTF-8, which is roughly how git itself tells text from binary. */
function decodeText(bytes: Uint8Array): TextState {
  const size = bytes.length;
  const sample = bytes.subarray(0, MAX_TEXT_BYTES);
  if (sample.subarray(0, 8000).includes(0)) return { status: "binary", size };
  try {
    // At the cut-off point a multi-byte character may be split; non-fatal
    // decoding of a truncated tail only affects that last character.
    const truncated = size > MAX_TEXT_BYTES;
    const text = new TextDecoder("utf-8", { fatal: !truncated }).decode(sample);
    return { status: "text", text, truncated, size };
  } catch {
    return { status: "binary", size };
  }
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
  // scripts or load forms into the page.
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false }) as string), [text]);
  return <div className="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function BlobPage() {
  const { repoId } = useParams<{ repoId: string }>();
  const [searchParams] = useSearchParams();
  const ref = searchParams.get("ref") ?? "";
  const path = searchParams.get("path") ?? "";

  const [repo, setRepo] = useState<Repo | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [textState, setTextState] = useState<TextState | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const kind = kindFor(path);
  const lowerPath = path.toLowerCase();
  const isLegacyDoc = lowerPath.endsWith(".doc") && !lowerPath.endsWith(".docx");
  const inlineUrl = repoId ? api.inlineBlobUrl(repoId, ref, path) : "";

  useEffect(() => {
    if (!repoId) return;
    api.getRepo(repoId).then(setRepo).catch((e) => setError(e.message));
  }, [repoId]);

  useSetRepoHeaderName(repo?.name ?? null);

  useEffect(() => {
    if (!repoId || !ref || !path) return;
    setError(null);
    setHtml(null);
    setTextState(null);
    setShowSource(false);

    if (kind === "word") {
      setLoading(true);
      api
        .getPreview(repoId, ref, path)
        .then((r) => setHtml(r.html))
        .catch((e) => setError(e.message))
        .finally(() => setLoading(false));
      return;
    }

    if (kind === "text" || kind === "markdown") {
      setLoading(true);
      let cancelled = false;
      fetch(inlineUrl)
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
    }

    // Images, PDFs, audio and video load straight from the URL in the page.
    setLoading(false);
  }, [repoId, ref, path, kind, inlineUrl]);

  if (!repoId || !ref || !path) return <p style={{ color: "var(--danger)" }}>Missing ref or path.</p>;

  const fileName = path.split("/").pop() ?? path;

  return (
    <div>
      <p>
        <Link to={`/repos/${repoId}`}>← Back to {repo?.name ?? "repo"}</Link>
      </p>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
          <div>
            <strong className="mono" style={{ fontSize: 16 }}>{path}</strong>
            <div style={{ color: "var(--muted)", fontSize: 13 }}>
              at {ref}
              {textState && ` · ${formatBytes(textState.size)}`}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {kind === "markdown" && textState?.status === "text" && (
              <button onClick={() => setShowSource((v) => !v)}>{showSource ? "Preview" : "Source"}</button>
            )}
            {kind === "pdf" && (
              <a href={inlineUrl} target="_blank" rel="noreferrer">
                <button>Open in new tab</button>
              </a>
            )}
            <a href={api.blobUrl(repoId, ref, path)}>
              <button>Download</button>
            </a>
          </div>
        </div>
      </div>

      <div className="card">
        {loading && <p>Loading preview...</p>}

        {!loading && error && (
          <div>
            <p style={{ color: "var(--danger)" }}>Couldn't render a preview: {error}</p>
            <p style={{ color: "var(--muted)", fontSize: 13 }}>Use the Download button above to open it instead.</p>
          </div>
        )}

        {!loading && !error && kind === "word" && html !== null && (
          <div>
            {isLegacyDoc && (
              <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 0 }}>
                This is a legacy <code className="mono">.doc</code> file — showing extracted text only; original
                formatting (bold, tables, styles) isn't preserved. Convert it to <code className="mono">.docx</code>{" "}
                for full-fidelity rendering and redline diffs.
              </p>
            )}
            <div className="formatted-view">
              <div dangerouslySetInnerHTML={{ __html: html }} />
            </div>
          </div>
        )}

        {!loading && !error && kind === "image" && (
          <div className="media-view">
            <img src={inlineUrl} alt={fileName} onError={() => setError("the image couldn't be displayed")} />
          </div>
        )}

        {!loading && !error && kind === "pdf" && <iframe className="pdf-view" src={inlineUrl} title={fileName} />}

        {!loading && !error && kind === "audio" && (
          <audio controls src={inlineUrl} style={{ width: "100%" }}>
            Your browser can't play this audio file.
          </audio>
        )}

        {!loading && !error && kind === "video" && (
          <div className="media-view">
            <video controls src={inlineUrl}>
              Your browser can't play this video file.
            </video>
          </div>
        )}

        {!loading && !error && textState?.status === "binary" && (
          <p style={{ color: "var(--muted)", marginBottom: 0 }}>
            This is a binary file ({formatBytes(textState.size)}), so it can't be shown as text. Download it above to
            open it in the program it belongs to.
          </p>
        )}

        {!loading && !error && textState?.status === "text" && (
          <>
            {textState.truncated && (
              <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 0 }}>
                This file is large, so only the first {formatBytes(MAX_TEXT_BYTES)} is shown. Download it to see the
                rest.
              </p>
            )}
            {kind === "markdown" && !showSource ? (
              <MarkdownView text={textState.text} />
            ) : (
              <TextView text={textState.text} />
            )}
          </>
        )}
      </div>
    </div>
  );
}
