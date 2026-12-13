// Rendered preview pane for HTML and Markdown files.
//
// HTML route (chosen for robustness): the buffer's HTML goes into a
// sandboxed iframe via srcDoc, with a <base> tag rewritten to the
// file's directory served through Tauri's asset protocol
// (convertFileSrc, scoped to the project/notes roots in
// tauri.conf.json). Relative css/js/img therefore resolve exactly as
// in a browser, while the preview stays live: it re-renders from the
// buffer as you type (debounced) and whenever a save lands (so a CSS
// file saved in another tab refreshes too). The iframe is sandboxed
// with allow-scripts only — no same-origin, no Tauri IPC, no access
// to the app around it. Scripts that need localStorage/cookies will
// fail inside the sandbox; "Open in browser" covers those cases.
//
// Markdown reuses the app's own Markdown renderer (shared/markdown).
import { useEffect, useMemo, useState } from "react";
import { Markdown } from "../../shared/markdown";
import * as api from "../../services/tauri";

export function previewKindForPath(path: string): "html" | "md" | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "md";
  return null;
}

function resolveLocal(dir: string, ref: string): string {
  const parts = (dir + "/" + ref.replace(/^\/+/, "")).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "." || part === "") {
      if (out.length === 0) out.push("");
      continue;
    }
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** Point relative src/href/poster at real files via the asset
 * protocol, so css/js/img load exactly like in a browser. A <base>
 * is also injected (below) for anything generated at runtime. */
function rewriteAssets(html: string, filePath: string): string {
  const dir = filePath.slice(0, filePath.lastIndexOf("/"));
  if (!dir || !api.assetUrlFor(dir)) return html;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const fix = (el: Element, attr: string) => {
      const v = el.getAttribute(attr);
      if (!v || /^(https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i.test(v)) return;
      const url = api.assetUrlFor(resolveLocal(dir, v.split("#")[0].split("?")[0]));
      if (url) el.setAttribute(attr, url);
    };
    doc.querySelectorAll("[src]").forEach((el) => fix(el, "src"));
    doc.querySelectorAll("[href]").forEach((el) => fix(el, "href"));
    doc.querySelectorAll("[poster]").forEach((el) => fix(el, "poster"));
    return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
  } catch {
    return html;
  }
}

function withBase(html: string, baseUrl: string | null): string {
  if (!baseUrl) return html;
  const baseTag = `<base href="${baseUrl}">`;
  const head = html.match(/<head[^>]*>/i);
  if (head && head.index !== undefined) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + baseTag + html.slice(at);
  }
  return baseTag + html;
}

export function HtmlPreview({
  path,
  content,
  reloadKey,
}: {
  path: string;
  content: string;
  /** Bumps on every save anywhere — forces a fresh render. */
  reloadKey: number;
}) {
  const kind = previewKindForPath(path);
  const [debounced, setDebounced] = useState(content);
  const [nonce, setNonce] = useState(0);

  // Live preview: follow the buffer, debounced so typing stays smooth.
  useEffect(() => {
    const t = setTimeout(() => setDebounced(content), 300);
    return () => clearTimeout(t);
  }, [content]);

  // A save (this file or a linked asset) refreshes the preview.
  useEffect(() => {
    if (reloadKey > 0) setNonce((n) => n + 1);
  }, [reloadKey]);

  const srcDoc = useMemo(
    () =>
      kind === "html"
        ? withBase(rewriteAssets(debounced, path), api.assetDirUrl(path))
        : "",
    [kind, debounced, path],
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-white">
      <div className="flex h-[30px] flex-none items-center gap-2 border-b border-line bg-panel px-3 text-[11px] text-muted">
        <span className="font-semibold tracking-wide text-amber2">
          {kind === "md" ? "MARKDOWN PREVIEW" : "HTML PREVIEW"}
        </span>
        <span className="truncate font-mono text-faint">{path.split("/").pop()}</span>
        <span className="ml-auto flex items-center gap-1.5">
          <span className="text-faint">sandboxed · live</span>
          <button
            onClick={() => setNonce((n) => n + 1)}
            title="Reload preview"
            className="rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-ink"
          >
            Reload
          </button>
          {kind === "html" && (
            <button
              onClick={() => api.openExternalPath(path).catch(() => {})}
              title="Open this file in your system browser"
              className="rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-ink"
            >
              Open in browser
            </button>
          )}
        </span>
      </div>
      {kind === "md" ? (
        <div tabIndex={0} data-scroll className="min-h-0 flex-1 overflow-auto bg-bg px-6 py-5 outline-none">
          <div className="mx-auto max-w-[760px]">
            <Markdown text={debounced} />
          </div>
        </div>
      ) : (
        <iframe
          key={nonce}
          title="HTML preview"
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      )}
    </div>
  );
}
