import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api, type Repo } from "../api/client.js";
import { useSetRepoHeaderName } from "../context/repoHeader.js";
import { FileBreadcrumb, FileDisplay } from "../components/FileFrame.js";

/** A file from the server at a given branch or commit, shown GitHub-style. */
export function BlobPage() {
  const { repoId } = useParams<{ repoId: string }>();
  const [searchParams] = useSearchParams();
  const ref = searchParams.get("ref") ?? "";
  const path = searchParams.get("path") ?? "";

  const [repo, setRepo] = useState<Repo | null>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  // Legacy .doc only: the server's extracted text (the browser can't read .doc).
  const [legacyHtml, setLegacyHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lowerPath = path.toLowerCase();
  const isLegacyDoc = lowerPath.endsWith(".doc");

  useEffect(() => {
    if (!repoId) return;
    api.getRepo(repoId).then(setRepo).catch((e) => setError(e.message));
  }, [repoId]);

  useSetRepoHeaderName(repo?.name ?? null);

  useEffect(() => {
    if (!repoId || !ref || !path) return;
    let cancelled = false;
    setBytes(null);
    setLegacyHtml(null);
    setError(null);
    fetch(api.blobUrl(repoId, ref, path))
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error ?? `Request failed: ${res.status}`);
        }
        return new Uint8Array(await res.arrayBuffer());
      })
      .then((b) => !cancelled && setBytes(b))
      .catch((e) => !cancelled && setError(e.message));
    if (isLegacyDoc) {
      api
        .getPreview(repoId, ref, path)
        .then((r) => !cancelled && setLegacyHtml(r.html))
        .catch((e) => !cancelled && setError(e.message));
    }
    return () => {
      cancelled = true;
    };
  }, [repoId, ref, path, isLegacyDoc]);

  if (!repoId || !ref || !path) return <p style={{ color: "var(--danger)" }}>Missing ref or path.</p>;

  return (
    <div>
      <FileBreadcrumb branch={ref} repoName={repo?.name ?? "repo"} repoHref={`/repos/${repoId}`} path={path} />
      <FileDisplay
        path={path}
        bytes={bytes}
        error={error}
        override={
          isLegacyDoc && legacyHtml !== null ? (
            <div style={{ padding: 16 }}>
              <p className="file-note" style={{ padding: 0 }}>
                This is a legacy <code>.doc</code> file, so only its text is shown; formatting isn't preserved. Convert
                it to <code>.docx</code> to see it as Word lays it out.
              </p>
              <div className="formatted-view">
                <div dangerouslySetInnerHTML={{ __html: legacyHtml }} />
              </div>
            </div>
          ) : undefined
        }
      />
    </div>
  );
}
