import { useEffect, useRef, useState } from "react";
import { api, type PullRequest } from "../api/client.js";
import { docxBytesToHtml } from "../local/docxPreview.js";
import { RedlineEditor } from "./RedlineEditor.js";
// Deep imports: browser-safe modules only (see docxPreview.ts).
import { htmlToNumberedText } from "@gitlaw/core/src/diff/numberedText.js";
import { overlayLocalEdits, unchangedText, type EditableChange } from "@gitlaw/core/src/diff/editableRedline.js";
import { saveEditsToDocx, type EditorContent } from "@gitlaw/core/src/diff/docxPatch.js";

interface SignDoc {
  bytes: Uint8Array;
  /** The PR's text of this document, and what Save last left it as. */
  headText: string;
  savedText: string;
  changes: EditableChange[];
}

const textOf = async (bytes: Uint8Array) => htmlToNumberedText(await docxBytesToHtml(bytes));

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Signing a pull request, on its own page: its documents as they'd be if it
 * merged, in the Local tab's editor. Save keeps the signature here; Push
 * has the server put it on the signer's own branch, which opens a pull
 * request for the other party. No local folder is involved.
 */
export function SignPanel({
  repoId,
  pr,
  branch,
  paths,
  onClose,
  onPushed,
}: {
  repoId: string;
  pr: PullRequest;
  /** The branch the signature will go on. */
  branch: string;
  paths: string[];
  onClose: () => void;
  onPushed: (prId: string) => void;
}) {
  const [docs, setDocs] = useState<Record<string, SignDoc> | null>(null);
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [pushing, setPushing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The version being signed. The server refuses the push if the PR has
  // moved on since, so nobody signs text they weren't shown.
  const headSha = useRef(pr.head_sha).current;

  useEffect(() => {
    let cancelled = false;
    Promise.all(
      paths.map(async (path): Promise<[string, SignDoc]> => {
        const res = await fetch(api.blobUrl(repoId, headSha, path));
        if (!res.ok) throw new Error(`Couldn't open ${path}.`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const text = await textOf(bytes);
        return [path, { bytes, headText: text, savedText: text, changes: unchangedText(text) }];
      })
    )
      .then((entries) => !cancelled && setDocs(Object.fromEntries(entries)))
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function save(path: string, original: EditorContent, edited: EditorContent) {
    const doc = docs![path];
    // slice(): the .docx reader takes the whole underlying buffer.
    const bytes = (await saveEditsToDocx(doc.bytes, original, edited)).slice();
    const savedText = await textOf(bytes);
    // Reload the editor from the saved file, so what's on screen (and what
    // Discard goes back to) is exactly what Push will send.
    const changes = overlayLocalEdits(unchangedText(doc.headText), doc.headText, savedText);
    if (!changes) throw new Error("The saved document doesn't line up with this pull request's version.");
    setDocs((prev) => ({ ...prev, [path]: { ...doc, bytes, savedText, changes } }));
  }

  const unsaved = Object.values(dirty).some(Boolean);
  const signed = Object.entries(docs ?? {}).filter(([, d]) => d.savedText !== d.headText);

  async function push() {
    setPushing(true);
    setError(null);
    try {
      const files = signed.map(([path, d]) => ({ path, contentBase64: toBase64(d.bytes) }));
      onPushed((await api.signPr(repoId, pr.id, headSha, files)).id);
    } catch (e: any) {
      setError(e.message);
      setPushing(false);
    }
  }

  function close() {
    if ((unsaved || signed.length > 0) && !window.confirm("Close without pushing your signature? It will be lost.")) return;
    onClose();
  }

  const hint = unsaved
    ? "Save or discard your edits first."
    : signed.length === 0
      ? "Type your signature and Save it first."
      : null;

  return (
    <div className="card">
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
        <h3 style={{ margin: 0 }}>
          Sign on <span className="mono">{branch}</span>
        </h3>
        <span style={{ flex: 1 }} />
        <button onClick={close} disabled={pushing}>
          Close
        </button>
        <button className="primary" onClick={push} disabled={pushing || hint !== null} title={hint ?? undefined}>
          {pushing ? "Pushing…" : "Push signature"}
        </button>
      </div>
      <p style={{ color: "var(--muted)", fontSize: 13 }}>
        This is the contract with {pr.branch}'s changes included. Type your signature where it belongs, Save, then Push:
        that opens a pull request for the other party, who will see everything you changed here.
      </p>
      {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      {!docs && !error && <p>Opening the editor…</p>}
      {docs &&
        paths.map((path) => (
          <div key={path}>
            {paths.length > 1 && <h4 className="mono">{path}</h4>}
            <div className="word-edit">
              <RedlineEditor
                changes={docs[path].changes}
                onSave={(original, edited) => save(path, original, edited)}
                onDirtyChange={(d) => setDirty((prev) => ({ ...prev, [path]: d }))}
                savedMessage="Saved. Push your signature when you're ready."
                page
              />
            </div>
          </div>
        ))}
    </div>
  );
}
