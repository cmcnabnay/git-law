import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, type Repo } from "../api/client.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { FileViewer, fileKind } from "../components/FileViewer.js";

export function BlobPage() {
  const { repoId } = useParams<{ repoId: string }>();
  const [searchParams] = useSearchParams();
  const ref = searchParams.get("ref") ?? "";
  const path = searchParams.get("path") ?? "";

  const [repo, setRepo] = useState<Repo | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const isWord = fileKind(path) === "word";
  const lowerPath = path.toLowerCase();
  const isLegacyDoc = lowerPath.endsWith(".doc") && !lowerPath.endsWith(".docx");
  // Memoized so the viewer doesn't refetch on every render.
  const source = useMemo(() => ({ url: repoId ? api.inlineBlobUrl(repoId, ref, path) : "" }), [repoId, ref, path]);

  useEffect(() => {
    if (!repoId) return;
    api.getRepo(repoId).then(setRepo).catch((e) => setError(e.message));
  }, [repoId]);

  useSetRepoHeaderName(repo?.name ?? null);

  useEffect(() => {
    if (!repoId || !ref || !path || !isWord) return;
    setLoading(true);
    setError(null);
    setHtml(null);
    api
      .getPreview(repoId, ref, path)
      .then((r) => setHtml(r.html))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [repoId, ref, path, isWord]);

  if (!repoId || !ref || !path) return <p style={{ color: "var(--danger)" }}>Missing ref or path.</p>;

  return (
    <div>
      <p>
        <Link to={`/repos/${repoId}`}>← Back to {repo?.name ?? "repo"}</Link>
      </p>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
          <div>
            <strong className="mono" style={{ fontSize: 16 }}>{path}</strong>
            <div style={{ color: "var(--muted)", fontSize: 13 }}>at {ref}</div>
          </div>
          <a href={api.blobUrl(repoId, ref, path)}>
            <button>Download</button>
          </a>
        </div>
      </div>

      <div className="card">
        {!isWord && <FileViewer path={path} source={source} />}

        {isWord && loading && <p>Loading preview...</p>}

        {isWord && !loading && error && (
          <div>
            <p style={{ color: "var(--danger)" }}>Couldn't render a preview: {error}</p>
            <p style={{ color: "var(--muted)", fontSize: 13 }}>
              Use the Download button above to open it in Word or LibreOffice instead.
            </p>
          </div>
        )}

        {isWord && !loading && !error && html !== null && (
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
      </div>
    </div>
  );
}
