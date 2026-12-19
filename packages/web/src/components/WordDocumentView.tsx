import { useEffect, useRef, useState } from "react";
import { renderAsync } from "docx-preview";

/**
 * Shows a .docx the way Word lays it out: its own page size and margins,
 * fonts, paragraph and run formatting, tables, numbering, headers and
 * footers, one white page after another on a gray background.
 *
 * Anyone can push a document, so the rendering is kept contained:
 * - it lives in a shadow root, so the document's own styles can't restyle
 *   the rest of the page (and the app's styles don't bleed into it);
 * - "altChunk" parts, which docx-preview would show as embedded HTML in a
 *   same-origin iframe, are not rendered;
 * - links are kept only for http(s) and mailto, and open in a new tab.
 */
export function WordDocumentView({
  bytes,
  onRendered,
}: {
  bytes: Uint8Array;
  /** Told how many pages the document laid out to. */
  onRendered?: (pages: number) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(true);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    shadow.replaceChildren();
    const styleContainer = document.createElement("div");
    const bodyContainer = document.createElement("div");
    shadow.append(styleContainer, bodyContainer);
    // Room around the pages, like Word's gray canvas.
    const frame = document.createElement("style");
    frame.textContent = `
      :host { display: block; }
      .docx-wrapper { padding: 24px 0 !important; }
      .docx-wrapper > section.docx { margin-bottom: 24px !important; }
      a { color: #2563eb; }
    `;
    styleContainer.append(frame);

    setError(null);
    setRendering(true);
    renderAsync(new Uint8Array(bytes), bodyContainer, styleContainer, {
      className: "docx",
      inWrapper: true,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      renderAltChunks: false,
      renderChanges: false,
      renderComments: false,
      useBase64URL: false,
      experimental: false,
    })
      .then(() => {
        if (cancelled) return;
        onRendered?.(bodyContainer.querySelectorAll("section.docx").length);
        for (const a of Array.from(bodyContainer.querySelectorAll("a"))) {
          const href = a.getAttribute("href") ?? "";
          if (/^(https?:|mailto:)/i.test(href.trim())) {
            a.setAttribute("target", "_blank");
            a.setAttribute("rel", "noopener noreferrer");
          } else if (!href.startsWith("#")) {
            a.removeAttribute("href");
          }
        }
      })
      .catch((e) => !cancelled && setError(e?.message ?? String(e)))
      .finally(() => !cancelled && setRendering(false));

    return () => {
      cancelled = true;
    };
  }, [bytes]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      {rendering && <p className="file-note">Laying out the document…</p>}
      {error && <p className="file-note" style={{ color: "var(--danger)" }}>Couldn't lay out this document: {error}</p>}
      <div ref={hostRef} className="word-view" />
    </div>
  );
}
