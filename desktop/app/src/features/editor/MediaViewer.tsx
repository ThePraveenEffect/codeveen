// Image + PDF preview — VS Code opens PNGs in an image viewer and
// PDFs in a document viewer, never as broken text. Bytes come from
// the Rust read_binary_file command (allowlisted, size-capped);
// images render natively, PDFs render with Mozilla's pdf.js (the
// same engine Firefox uses) page by page onto canvases.
import { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { fmtBytes } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import * as api from "../../services/tauri";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export type { MediaKind } from "./tree";
export { mediaKindForPath } from "./tree";
import type { MediaKind } from "./tree";

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function MediaViewer({ path, kind }: { path: string; kind: MediaKind }) {
  return kind === "pdf" ? <PdfViewer path={path} /> : <ImageViewer path={path} />;
}

function ViewerShell({
  path,
  toolbar,
  children,
}: {
  path: string;
  toolbar: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#0a0a0d]">
      <div className="flex h-[36px] flex-none items-center gap-1.5 border-b border-line bg-panel px-3">
        {toolbar}
        <button
          onClick={() => api.openExternalPath(path).catch(() => {})}
          title="Open with your system viewer"
          className="ml-auto flex items-center gap-1 rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11.5px] text-muted hover:text-ink"
        >
          <Icon d={ICONS.external} size={11} /> Open in system app
        </button>
      </div>
      {children}
    </div>
  );
}

function ZoomBtns({
  label,
  onZoomOut,
  onZoomIn,
  onFit,
  onActual,
}: {
  label: string;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFit: () => void;
  onActual?: () => void;
}) {
  return (
    <>
      <div className="flex items-center gap-0.5 rounded-[8px] border border-line bg-panel2 p-0.5">
        <button title="Zoom out" onClick={onZoomOut} className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] text-[14px] text-muted hover:bg-panel3 hover:text-ink">−</button>
        <span className="w-[52px] text-center font-mono text-[11px] text-muted">{label}</span>
        <button title="Zoom in" onClick={onZoomIn} className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] text-[14px] text-muted hover:bg-panel3 hover:text-ink">+</button>
      </div>
      <button onClick={onFit} className="rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11.5px] text-muted hover:text-ink">
        Fit
      </button>
      {onActual && (
        <button onClick={onActual} className="rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11.5px] text-muted hover:text-ink">
          100%
        </button>
      )}
    </>
  );
}

// ------------------------------------------------------------------
// Image viewer: fit / 100% / zoom, drag to pan, checkerboard behind
// transparency (the VS Code + Photoshop convention).
// ------------------------------------------------------------------

function ImageViewer({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [size, setSize] = useState(0);
  const [scale, setScale] = useState<number | null>(null); // null = fit
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  useEffect(() => {
    let alive = true;
    setSrc(null);
    setError(null);
    setScale(null);
    setPan({ x: 0, y: 0 });
    api
      .readBinaryFile(path)
      .then((f) => {
        if (!alive) return;
        setSize(f.size);
        setSrc(`data:${f.mime};base64,${f.base64}`);
      })
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [path]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const fitScale =
    natural && box.w > 0
      ? Math.min((box.w - 48) / natural.w, (box.h - 48) / natural.h, 1)
      : 1;
  const shown = scale ?? fitScale;
  const zoomBy = useCallback(
    (factor: number) => {
      setScale((s) => {
        const base = s ?? fitScale;
        return Math.min(16, Math.max(0.05, base * factor));
      });
    },
    [fitScale],
  );

  return (
    <ViewerShell
      path={path}
      toolbar={
        <>
          <ZoomBtns
            label={`${Math.round(shown * 100)}%`}
            onZoomOut={() => zoomBy(1 / 1.25)}
            onZoomIn={() => zoomBy(1.25)}
            onFit={() => {
              setScale(null);
              setPan({ x: 0, y: 0 });
            }}
            onActual={() => {
              setScale(1);
              setPan({ x: 0, y: 0 });
            }}
          />
          <span className="ml-2 font-mono text-[11px] text-faint">
            {natural ? `${natural.w} × ${natural.h}` : "…"}
            {size ? ` · ${fmtBytes(size)}` : ""}
          </span>
        </>
      }
    >
      <div
        ref={boxRef}
        className="checkerboard relative min-h-0 flex-1 overflow-hidden"
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12);
          }
        }}
        onPointerDown={(e) => {
          if (shown <= fitScale) return;
          dragRef.current = { startX: e.clientX, startY: e.clientY, panX: pan.x, panY: pan.y };
          (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          setPan({ x: d.panX + (e.clientX - d.startX), y: d.panY + (e.clientY - d.startY) });
        }}
        onPointerUp={() => (dragRef.current = null)}
        onDoubleClick={() => {
          if (scale === null) setScale(1);
          else {
            setScale(null);
            setPan({ x: 0, y: 0 });
          }
        }}
        style={{ cursor: shown > fitScale ? "grab" : "default" }}
      >
        {error && (
          <div className="grid h-full place-items-center px-8 text-center text-[13px] text-red">
            Could not load this image: {error}
          </div>
        )}
        {!src && !error && (
          <div className="grid h-full place-items-center text-[13px] text-faint">Loading image…</div>
        )}
        {src && (
          <img
            src={src}
            alt={path.split("/").pop() ?? "image"}
            draggable={false}
            onLoad={(e) =>
              setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
            }
            className="absolute left-1/2 top-1/2 max-w-none select-none shadow-2xl"
            style={{
              width: natural ? natural.w * shown : undefined,
              height: natural ? natural.h * shown : undefined,
              transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px))`,
              imageRendering: shown >= 3 ? "pixelated" : "auto",
            }}
          />
        )}
      </div>
      <div className="flex h-[26px] flex-none items-center gap-3 border-t border-line bg-panel px-3 text-[11px] text-muted">
        <span>Image preview</span>
        <span className="ml-auto">Ctrl+scroll zooms · drag pans when zoomed · double-click toggles fit / 100%</span>
      </div>
    </ViewerShell>
  );
}

// ------------------------------------------------------------------
// PDF viewer: pdf.js renders every page; scroll to read, zoom
// re-renders at the new scale (crisp text, not a stretched bitmap).
// ------------------------------------------------------------------

function PdfViewer({ path }: { path: string }) {
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState(0);
  const [zoom, setZoom] = useState(1); // multiplier over fit-width
  const [page, setPage] = useState(1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const canvasRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  const [boxW, setBoxW] = useState(0);

  useEffect(() => {
    let alive = true;
    let task: pdfjs.PDFDocumentLoadingTask | null = null;
    setDoc(null);
    setError(null);
    setZoom(1);
    setPage(1);
    (async () => {
      try {
        const f = await api.readBinaryFile(path);
        if (!alive) return;
        setSize(f.size);
        task = pdfjs.getDocument({ data: base64ToBytes(f.base64) });
        const loaded = await task.promise;
        if (!alive) {
          task.destroy().catch(() => {});
          return;
        }
        setDoc(loaded);
      } catch (e) {
        if (alive) setError(String(e));
      }
    })();
    return () => {
      alive = false;
      task?.destroy().catch(() => {});
    };
  }, [path]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setBoxW(el.clientWidth);
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, [doc]);

  // Render all pages whenever doc / zoom / width changes.
  useEffect(() => {
    if (!doc || boxW === 0) return;
    let cancelled = false;
    const tasks: pdfjs.RenderTask[] = [];
    (async () => {
      for (let n = 1; n <= doc.numPages; n++) {
        if (cancelled) return;
        const pdfPage = await doc.getPage(n);
        const base = pdfPage.getViewport({ scale: 1 });
        const fit = Math.max(0.2, (boxW - 64) / base.width);
        const scale = fit * zoom;
        const viewport = pdfPage.getViewport({ scale });
        const canvas = canvasRefs.current[n - 1];
        if (!canvas) continue;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        const task = pdfPage.render({
          canvas,
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        tasks.push(task);
        await task.promise.catch(() => {});
      }
    })();
    return () => {
      cancelled = true;
      tasks.forEach((t) => t.cancel());
    };
  }, [doc, zoom, boxW]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const mid = el.scrollTop + el.clientHeight / 3;
    let current = 1;
    pageRefs.current.forEach((div, i) => {
      if (div && div.offsetTop <= mid) current = i + 1;
    });
    setPage(current);
  };

  const jumpTo = (n: number) => {
    const div = pageRefs.current[n - 1];
    if (div) div.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <ViewerShell
      path={path}
      toolbar={
        <>
          <ZoomBtns
            label={`${Math.round(zoom * 100)}%`}
            onZoomOut={() => setZoom((z) => Math.max(0.25, z / 1.25))}
            onZoomIn={() => setZoom((z) => Math.min(4, z * 1.25))}
            onFit={() => setZoom(1)}
          />
          {doc && (
            <>
              <span className="ml-2 font-mono text-[11px] text-faint">
                Page {page} / {doc.numPages}
                {size ? ` · ${fmtBytes(size)}` : ""}
              </span>
              <div className="ml-1 flex gap-0.5">
                <button
                  title="Previous page"
                  onClick={() => jumpTo(Math.max(1, page - 1))}
                  className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] border border-line bg-panel2 text-muted hover:text-ink"
                >
                  ↑
                </button>
                <button
                  title="Next page"
                  onClick={() => jumpTo(Math.min(doc.numPages, page + 1))}
                  className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] border border-line bg-panel2 text-muted hover:text-ink"
                >
                  ↓
                </button>
              </div>
            </>
          )}
        </>
      }
    >
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            setZoom((z) => Math.min(4, Math.max(0.25, z * (e.deltaY < 0 ? 1.12 : 1 / 1.12))));
          }
        }}
        tabIndex={0}
        data-scroll
        className="min-h-0 flex-1 overflow-y-auto bg-[#101014] px-4 py-6 outline-none"
      >
        {error && (
          <div className="mx-auto max-w-[480px] rounded-[10px] border border-red/30 bg-red/10 px-4 py-3 text-center text-[13px] text-red">
            Could not render this PDF here: {error}
            <div className="mt-1 text-muted">Use “Open in system app” above — the file itself is untouched.</div>
          </div>
        )}
        {!doc && !error && (
          <div className="grid h-full place-items-center text-[13px] text-faint">Loading PDF…</div>
        )}
        {doc &&
          Array.from({ length: doc.numPages }, (_, i) => (
            <div
              key={i}
              ref={(el) => {
                pageRefs.current[i] = el;
              }}
              className="mb-5 flex flex-col items-center"
            >
              <canvas
                ref={(el) => {
                  canvasRefs.current[i] = el;
                }}
                className="rounded-[3px] bg-white shadow-[0_10px_40px_rgba(0,0,0,0.55)]"
              />
              <div className="mt-1.5 font-mono text-[10.5px] text-faint">
                {i + 1} / {doc.numPages}
              </div>
            </div>
          ))}
      </div>
      <div className="flex h-[26px] flex-none items-center gap-3 border-t border-line bg-panel px-3 text-[11px] text-muted">
        <span>PDF preview</span>
        <span className="ml-auto">Scroll reads · Ctrl+scroll zooms</span>
      </div>
    </ViewerShell>
  );
}
