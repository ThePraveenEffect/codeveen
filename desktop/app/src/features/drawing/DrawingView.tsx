// Whiteboard — Excalidraw/Miro-style infinite canvas for thinking in
// diagrams: boxes with text inside, arrows that stay attached to
// shapes, sticky notes, freehand pen, eraser. NOT a UI-design tool:
// no pages, no frames/artboards, no layers panel, no X/Y/W/H fields.
// The canvas is the whole screen; tools float on top of it.
//
// Boards persist as JSON in <project>/drawings/ and autosave.
// Old drawings migrate onto the single infinite canvas on load
// (see convert.ts); a new board opens blank.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ICONS, Icon } from "../../shared/icons";
import { toast } from "../../shared/toast";
import type { DrawingInfo, GraphData, ProjectFile, Thread } from "../../shared/types";
import * as api from "../../services/tauri";
import { defaultDoc, parseDrawing } from "./convert";
import { alignNodes, distributeNodes } from "./engine/align";
import { designToMermaid } from "./engine/mermaid";
import { bindTargetAt, nodeAbsBounds, recomputeBindings, stripBindingsForMove } from "./engine/bindings";
import { canvasToScreen, fitFrameToViewport, pageContentBounds, screenToCanvas, zoomAroundCursor } from "./engine/camera";
import {
  createNode,
  defaultNodeName,
  deleteNodes,
  duplicateNodes,
  findNode,
  insertNode,
  newId,
  normaliseBox,
  updateNodes,
} from "./engine/doc";
import { expandSelectionWithGroups, groupNodes, ungroupNodes } from "./engine/groups";
import { History } from "./engine/history";
import { hitTest } from "./engine/hitTest";
import { buildPenDraft, buildPenNode } from "./engine/pen";
import { HAND_FONT, render } from "./engine/render";
import {
  absoluteNodes,
  flipNodes,
  handleAtPoint,
  moveNodes,
  nodesIntersecting,
  resizeNodes,
  rotateNodes,
  selectionBounds,
  type HandleId,
} from "./engine/selection";
import { computeSnap, type Guide } from "./engine/snap";
import { pageToSvg } from "./engine/svg";
import type { Bounds, Camera, DesignFile, DesignNode, Frame, NodeType, Point } from "./engine/types";
import { reorderNodes } from "./engine/zorder";
import { DrawingToolbar, type DrawTool } from "./DrawingToolbar";
import { StylePanel, type BoardStyle } from "./StylePanel";

type Drag =
  | { type: "pan"; startScreen: Point; startCamera: Camera }
  | { type: "move"; startPt: Point; docAtStart: DesignFile; sel: string[]; pushed: boolean }
  | { type: "resize"; handle: HandleId; startPt: Point; docAtStart: DesignFile; bounds: Bounds; center: Point; angleStart: number }
  | { type: "marquee"; startPt: Point }
  | { type: "create"; startPt: Point; frame: Frame; sticky: boolean }
  | { type: "pen"; points: Point[]; frame: Frame }
  | { type: "erase"; pushed: boolean };

const SHAPE_TOOLS: Partial<Record<DrawTool, NodeType>> = {
  rect: "rect",
  ellipse: "ellipse",
  diamond: "diamond",
  triangle: "triangle",
  star: "star",
  line: "line",
  arrow: "arrow",
};

const DEFAULT_STYLE: BoardStyle = {
  stroke: "#E8E8EC",
  fill: "",
  fillStyle: "solid",
  strokeWidth: 2.5,
  strokeDash: undefined,
  rough: true,
  cornerRadius: 12,
  opacity: 1,
  fontSize: 20,
  labelColor: "#F4F4F7",
};

export function DrawingView({
  files = [],
  threads = [],
  graph = null,
  onLoadFiles,
  onLoadGraph,
  onOpenFile,
  onOpenThread,
  onSendToThread,
  onAskAgent,
}: {
  files?: ProjectFile[];
  threads?: Thread[];
  graph?: GraphData | null;
  onLoadFiles?: () => Promise<void> | void;
  onLoadGraph?: () => Promise<void> | void;
  onOpenFile?: (path: string) => void;
  onOpenThread?: (threadId: string) => void;
  onSendToThread?: (prompt: string, attachments: string[]) => void;
  onAskAgent?: (prompt: string, attachments: string[]) => void;
} = {}) {
  const [drawings, setDrawings] = useState<DrawingInfo[]>([]);
  const [name, setName] = useState("untitled");
  const [doc, setDocState] = useState<DesignFile>(() => defaultDoc("untitled"));
  const [selection, setSelection] = useState<string[]>([]);
  const [tool, setTool] = useState<DrawTool>("select");
  const [camera, setCameraState] = useState<Camera>({ x: 0, y: 0, zoom: 1 });
  const [grid, setGrid] = useState(true);
  const [guides, setGuides] = useState<Guide[]>([]);
  const [marquee, setMarquee] = useState<Bounds | null>(null);
  const [draft, setDraft] = useState<{ frameId: string; node: DesignNode } | null>(null);
  const [status, setStatus] = useState("");
  const [savedJson, setSavedJson] = useState("");
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [textEdit, setTextEdit] = useState<{ id: string; value: string; fresh: boolean } | null>(null);
  const [style, setStyle] = useState<BoardStyle>(DEFAULT_STYLE);
  const [menuOpen, setMenuOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [exportInfo, setExportInfo] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [, setHistTick] = useState(0);
  const [sizeTick, setSizeTick] = useState(0);
  const [spaceDown, setSpaceDown] = useState(false);

  const docRef = useRef(doc);
  const cameraRef = useRef(camera);
  const selectionRef = useRef(selection);
  const styleRef = useRef(style);
  const historyRef = useRef(new History());
  const dragRef = useRef<Drag | null>(null);
  const spaceRef = useRef(false);
  const lastPushRef = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fittedRef = useRef(false);
  const clipboardRef = useRef<DesignNode[]>([]);
  const pasteCountRef = useRef(0);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const page = doc.pages[0];
  const frame: Frame = page.frames[0];
  const dirty = JSON.stringify(doc) !== savedJson;
  const nodeCount = frame ? frame.nodes.length : 0;

  const setDoc = useCallback((next: DesignFile) => {
    const bound = recomputeBindings(next);
    docRef.current = bound;
    setDocState(bound);
  }, []);
  const setCamera = useCallback((next: Camera) => {
    cameraRef.current = next;
    setCameraState(next);
  }, []);
  const setSel = useCallback((ids: string[]) => {
    selectionRef.current = ids;
    setSelection(ids);
  }, []);

  const flashStatus = useCallback((msg: string) => {
    setStatus(msg);
    if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => setStatus(""), 5000);
  }, []);

  const pushHistory = useCallback(() => {
    historyRef.current.push(docRef.current);
    lastPushRef.current = Date.now();
    setHistTick((t) => t + 1);
  }, []);
  const pushBurst = useCallback(() => {
    if (Date.now() - lastPushRef.current > 800) pushHistory();
  }, [pushHistory]);
  const apply = useCallback(
    (next: DesignFile, push = true) => {
      if (push) pushHistory();
      setDoc(next);
    },
    [pushHistory, setDoc],
  );

  // --- Inserted images (Excalidraw-style): data-URL nodes travel in
  // the saved JSON; HTMLImageElements are decoded here for the
  // renderer (the canvas + SVG exporters both need real bitmaps).
  const [imageBitmaps, setImageBitmaps] = useState<Map<string, HTMLImageElement>>(new Map());
  const imageInputRef = useRef<HTMLInputElement>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const srcs = new Set<string>();
    for (const p of doc.pages)
      for (const f of p.frames)
        for (const n of f.nodes)
          if (n.type === "image" && n.src && !imageBitmaps.has(n.src)) srcs.add(n.src);
    if (srcs.size === 0) return;
    let live = true;
    for (const src of srcs) {
      const img = new Image();
      img.onload = () => {
        if (live)
          setImageBitmaps((m) => {
            const next = new Map(m);
            next.set(src, img);
            return next;
          });
      };
      img.src = src;
    }
    return () => {
      live = false;
    };
  }, [doc, imageBitmaps]);

  const insertImageFile = useCallback(
    async (file: File, at?: Point) => {
      if (!file.type.startsWith("image/")) return;
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const i = new Image();
          i.onload = () => resolve(i);
          i.onerror = () => reject(new Error("Could not decode that image"));
          i.src = dataUrl;
        });
        setImageBitmaps((m) => {
          const next = new Map(m);
          next.set(dataUrl, img);
          return next;
        });
        const d = docRef.current;
        const f = d.pages[0].frames[0];
        const scale = Math.min(1, 420 / Math.max(1, img.naturalWidth), 320 / Math.max(1, img.naturalHeight));
        const w = Math.max(8, Math.round(img.naturalWidth * scale));
        const h = Math.max(8, Math.round(img.naturalHeight * scale));
        const c =
          at ??
          screenToCanvas(
            { x: (containerRef.current?.clientWidth ?? 800) / 2, y: (containerRef.current?.clientHeight ?? 600) / 2 },
            cameraRef.current
          );
        const node = createNode("image", c.x - w / 2 - f.x, c.y - h / 2 - f.y, w, h, file.name.replace(/\.[^.]+$/, "") || "Image");
        node.src = dataUrl;
        node.fill = "";
        apply(insertNode(d, f.id, node));
        setSel([node.id]);
        setTool("select");
        flashStatus("Image inserted — drag to move, corner to resize");
      } catch {
        flashStatus("Could not insert that image");
      }
    },
    [apply, flashStatus, setSel]
  );

  // --- Laser pointer: ephemeral fading trail, never saved. ---
  const laserRef = useRef<{ x: number; y: number; t: number }[]>([]);
  const [laserTick, setLaserTick] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => {
      const now = Date.now();
      const before = laserRef.current.length;
      laserRef.current = laserRef.current.filter((p) => now - p.t < 900);
      if (laserRef.current.length > 0 || laserRef.current.length !== before) setLaserTick((t) => t + 1);
    }, 40);
    return () => clearInterval(iv);
  }, []);
  const pushLaser = useCallback((pt: Point) => {
    const trail = laserRef.current;
    const last = trail[trail.length - 1];
    if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 3 / Math.max(0.1, cameraRef.current.zoom)) return;
    trail.push({ x: pt.x, y: pt.y, t: Date.now() });
    if (trail.length > 400) trail.splice(0, trail.length - 400);
    setLaserTick((t) => t + 1);
  }, []);

  // Paste an image straight from the clipboard onto the canvas.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (files.length > 0) {
        e.preventDefault();
        for (const f of files) void insertImageFile(f);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [insertImageFile]);

  const fit = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const p = docRef.current.pages[0];
    const bounds = p ? pageContentBounds(p) : null;
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      setCamera(fitFrameToViewport(bounds, container.clientWidth, container.clientHeight, 72));
    } else {
      setCamera({ x: container.clientWidth / 2, y: container.clientHeight / 2, zoom: 1 });
    }
  }, [setCamera]);

  const loadDoc = useCallback(
    (next: DesignFile, docName: string, saved: boolean) => {
      historyRef.current = new History();
      setHistTick((t) => t + 1);
      setDoc(next);
      setName(docName);
      setSel([]);
      setTextEdit(null);
      setTool("select");
      setSavedJson(saved ? JSON.stringify(recomputeBindings(next)) : "");
      setLastSavedAt(saved ? new Date() : null);
      fittedRef.current = false;
      requestAnimationFrame(() => fit());
    },
    [fit, setDoc, setSel],
  );

  const refreshList = useCallback(async () => {
    try {
      const list = await api.listDrawings();
      setDrawings(list.filter((d) => !d.name.startsWith("autotest-")));
    } catch {
      setDrawings([]);
    }
  }, []);

  useEffect(() => {
    (async () => {
      await refreshList();
      try {
        const list = (await api.listDrawings()).filter((d) => !d.name.startsWith("autotest-"));
        const first = list[0];
        if (first) {
          const raw = await api.readDrawing(first.name);
          loadDoc(parseDrawing(first.name, raw), first.name, true);
          flashStatus(`Opened ${first.name}`);
        } else {
          flashStatus("Blank board — press R and drag to draw a box");
        }
      } catch {
        flashStatus("Desktop app required to load boards from disk");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = async (n: string) => {
    try {
      const raw = await api.readDrawing(n);
      loadDoc(parseDrawing(n, raw), n, true);
      setMenuOpen(false);
      flashStatus(`Opened ${n}`);
    } catch (e) {
      flashStatus(`Load failed: ${String(e)}`);
    }
  };

  const save = useCallback(
    async (silent = false) => {
      try {
        const payload = { ...docRef.current, name };
        const info = await api.writeDrawing(name, JSON.stringify(payload, null, 2));
        setName(info.name);
        setSavedJson(JSON.stringify(docRef.current));
        setLastSavedAt(new Date());
        if (!silent) flashStatus(`Saved drawings/${info.name}.json`);
        refreshList();
        return true;
      } catch (e) {
        if (!silent) flashStatus(`Save failed: ${String(e)}`);
        return false;
      }
    },
    [flashStatus, name, refreshList],
  );

  // Autosave: boards save themselves a moment after you stop drawing.
  useEffect(() => {
    if (!dirty || !name.trim()) return;
    if (nodeCount === 0 && savedJson === "") return;
    const t = setTimeout(() => {
      save(true);
    }, 1200);
    return () => clearTimeout(t);
  }, [dirty, doc, name, nodeCount, savedJson, save]);

  const exportSvgFile = useCallback(async (): Promise<string | null> => {
    const p = docRef.current.pages[0];
    const path = await api.exportDrawingSvg(name, pageToSvg(p));
    // Verify the file actually landed on disk before claiming export.
    const written = await api.readTextFile(path).catch(() => "");
    if (!written.includes("<svg")) throw new Error(`export verification failed for ${path}`);
    setExportInfo(`SVG ✓ ${path} (${written.length} bytes)`);
    return path;
  }, [name]);

  const exportSvg = useCallback(async () => {
    try {
      const path = await exportSvgFile();
      flashStatus(`Exported ${path}`);
    } catch (e) {
      flashStatus(`Export failed: ${String(e)}`);
    }
    setMenuOpen(false);
  }, [flashStatus, exportSvgFile]);

  const openNodeLink = useCallback(
    (link: NonNullable<DesignNode["link"]>) => {
      if (link.kind === "file") onOpenFile?.(link.target);
      else if (link.kind === "thread") onOpenThread?.(link.target);
    },
    [onOpenFile, onOpenThread],
  );

  const mapGraphToCanvas = useCallback(async () => {
    setMenuOpen(false);
    let g = graph;
    if (!g && onLoadGraph) {
      await onLoadGraph();
    }
    g = g ?? (await api.graphData().catch(() => null));
    if (!g || g.nodes.length === 0) {
      flashStatus("No codebase graph nodes found yet");
      return;
    }
    const degree = new Map<string, number>();
    for (const e of g.edges) {
      degree.set(e.src, (degree.get(e.src) || 0) + 1);
      degree.set(e.dst, (degree.get(e.dst) || 0) + 1);
    }
    const picked = [...g.nodes]
      .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0))
      .slice(0, 12);
    const idSet = new Set(picked.map((n) => n.id));
    const d = docRef.current;
    const f = d.pages[0]?.frames[0];
    if (!f) return;
    const cols = 4;
    const boxW = 190;
    const boxH = 68;
    const gapX = 90;
    const gapY = 84;
    const startX = -((Math.min(cols, picked.length) * (boxW + gapX) - gapX) / 2);
    const startY = -((Math.ceil(picked.length / cols) * (boxH + gapY) - gapY) / 2);
    const placedNodes: DesignNode[] = [];
    const graphIdToNodeId = new Map<string, string>();
    const kindStroke: Record<string, string> = { file: "#60A5FA", thread: "#e45a3a", note: "#34D399" };
    const kindFill: Record<string, string> = { file: "#111A2E", thread: "#21190B", note: "#0E221A" };

    picked.forEach((gn, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const nid = newId("rect");
      graphIdToNodeId.set(gn.id, nid);
      const link: DesignNode["link"] | undefined =
        gn.kind === "thread" && gn.thread_id
          ? { kind: "thread", target: gn.thread_id, label: gn.label }
          : gn.path
            ? { kind: "file", target: gn.path, label: gn.label }
            : undefined;
      const bx = Math.round(startX + col * (boxW + gapX));
      const by = Math.round(startY + row * (boxH + gapY));
      const node = createNode("rect", bx, by, boxW, boxH, gn.label);
      node.id = nid;
      node.stroke = kindStroke[gn.kind] ?? "#E8E8EC";
      node.fill = kindFill[gn.kind] ?? "";
      node.fillStyle = "solid";
      node.strokeWidth = 2;
      node.cornerRadius = 12;
      node.rough = false;
      node.text = gn.label;
      node.fontSize = 15;
      node.labelColor = "#F4F4F7";
      node.link = link;
      placedNodes.push(node);
    });

    const edgeNodes: DesignNode[] = [];
    for (const e of g.edges) {
      if (!idSet.has(e.src) || !idSet.has(e.dst)) continue;
      const aId = graphIdToNodeId.get(e.src);
      const bId = graphIdToNodeId.get(e.dst);
      const aNode = placedNodes.find((n) => n.id === aId);
      const bNode = placedNodes.find((n) => n.id === bId);
      if (!aNode || !bNode) continue;
      const ax = aNode.x + aNode.width / 2;
      const ay = aNode.y + aNode.height / 2;
      const bx = bNode.x + bNode.width / 2;
      const by = bNode.y + bNode.height / 2;
      const mx = Math.min(ax, bx);
      const my = Math.min(ay, by);
      const arrow = createNode("arrow", mx, my, Math.max(1, Math.abs(bx - ax)), Math.max(1, Math.abs(by - ay)), "Link");
      arrow.points = [
        { x: ax - mx, y: ay - my },
        { x: bx - mx, y: by - my },
      ];
      arrow.stroke = e.kind === "mentions" ? "#e45a3a" : "#64748B";
      arrow.strokeWidth = 1.5;
      arrow.rough = false;
      arrow.startBinding = aNode.id;
      arrow.endBinding = bNode.id;
      arrow.headEnd = "triangle";
      edgeNodes.push(arrow);
      if (edgeNodes.length >= 24) break;
    }

    const nextDoc: DesignFile = {
      ...d,
      pages: d.pages.map((p, pi) =>
        pi === 0
          ? {
              ...p,
              frames: p.frames.map((fr, fi) =>
                fi === 0 ? { ...fr, nodes: [...fr.nodes, ...placedNodes, ...edgeNodes] } : fr,
              ),
            }
          : p,
      ),
    };
    apply(nextDoc);
    requestAnimationFrame(() => fit());
    flashStatus(`Mapped ${placedNodes.length} modules & ${edgeNodes.length} links from project graph`);
  }, [apply, fit, flashStatus, graph, onLoadGraph]);


  // Render the whole board (content bounds, 2x) to an offscreen
  // canvas — shared by PNG export and Copy-as-PNG.
  const renderBoardCanvas = useCallback((): HTMLCanvasElement | null => {
    const p = docRef.current.pages[0];
    const bounds = p ? pageContentBounds(p) : null;
    if (!bounds) return null;
    const pad = 48;
    const scale = Math.min(2, 4096 / Math.max(bounds.width + pad * 2, bounds.height + pad * 2));
    const w = Math.max(2, Math.ceil((bounds.width + pad * 2) * scale));
    const h = Math.max(2, Math.ceil((bounds.height + pad * 2) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const cam: Camera = {
      zoom: scale,
      x: pad * scale - bounds.x * scale,
      y: pad * scale - bounds.y * scale,
    };
    render(ctx, docRef.current, cam, [], { width: w, height: h }, { showGrid: false, pageId: p.id, images: imageBitmaps });
    return canvas;
  }, [imageBitmaps]);

  const exportPngFile = useCallback(async (): Promise<string | null> => {
    const canvas = renderBoardCanvas();
    if (!canvas) {
      flashStatus("Nothing to export yet — draw something first");
      return null;
    }
    const dataUrl = canvas.toDataURL("image/png");
    const path = await api.exportDrawingPng(name, dataUrl.split(",")[1] ?? "");
    // Verify bytes on disk before claiming the export worked.
    const written = await api.readBinaryFile(path).catch(() => null);
    if (!written || written.size === 0) throw new Error(`export verification failed for ${path}`);
    setExportInfo(`PNG ✓ ${path} (${written.size} bytes)`);
    return path;
  }, [flashStatus, name, renderBoardCanvas]);

  const copyPngToClipboard = useCallback(async () => {
    try {
      const canvas = renderBoardCanvas();
      if (!canvas) {
        flashStatus("Nothing to copy yet — draw something first");
        return;
      }
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
      if (!blob) throw new Error("png encode failed");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      toast.success("Board copied as PNG — paste anywhere (Ctrl+V).");
      flashStatus("Copied board as PNG to clipboard");
    } catch {
      flashStatus("Copy-as-PNG unavailable in this webview");
    }
    setMenuOpen(false);
  }, [flashStatus, renderBoardCanvas]);

  // Board JSON download/upload (Excalidraw's .excalidraw save/open).
  const downloadBoardJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(docRef.current, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name || "board"}.drawing.json`;
    a.click();
    URL.revokeObjectURL(url);
    flashStatus("Board JSON downloaded");
    setMenuOpen(false);
  }, [flashStatus, name]);

  const uploadBoardJson = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        const next = parseDrawing(file.name.replace(/\.drawing\.json$|\.json$/i, ""), text);
        loadDoc(next, next.name || "board", false);
        flashStatus("Board opened — autosave will persist it as drawings/");
      } catch {
        flashStatus("That file is not a CodeVeen board JSON");
      }
      setMenuOpen(false);
    },
    [flashStatus, loadDoc]
  );

  const exportPng = useCallback(async () => {
    try {
      const path = await exportPngFile();
      if (path) flashStatus(`Exported ${path}`);
    } catch {
      flashStatus("Export failed");
    }
    setMenuOpen(false);
  }, [flashStatus, exportPngFile]);

  // Export PNG+SVG and open a new thread on the selected agent.
  const askAgentAboutDrawing = useCallback(async () => {
    try {
      await save(true);
      const png = await exportPngFile();
      const svg = await exportSvgFile().catch(() => null);
      const nodes = docRef.current.pages.flatMap((pg) => pg.frames.flatMap((f) => f.nodes));
      const shapes = nodes
        .map((n) => `- ${n.name || n.type}${n.text ? `: "${n.text.slice(0, 60)}"` : ""}${n.link ? ` [linked: ${n.link.label}]` : ""}`)
        .slice(0, 40)
        .join("\n");
      const linked = nodes.filter((n) => n.link?.kind === "file").map((n) => n.link!.target);
      const prompt = `Look at my drawing "${name}" (attached as PNG + SVG).\n\nShapes:\n${shapes || "(empty board)"}\n\nProject context: this drawing belongs to the current CodeVeen workspace project. Review the diagram, point out anything unclear or wrong, and suggest concrete improvements.`;
      const attachments = [png, svg, ...linked].filter((x): x is string => !!x);
      if (onAskAgent) onAskAgent(prompt, attachments);
      else onSendToThread?.(prompt, attachments);
      flashStatus("Sent to agent with PNG + SVG attached");
    } catch (e) {
      flashStatus(`Ask agent failed: ${String(e)}`);
    }
  }, [exportPngFile, exportSvgFile, flashStatus, name, onAskAgent, onSendToThread, save]);

  // ---- canvas sizing + render ----
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(container.clientWidth * dpr));
      canvas.height = Math.max(1, Math.round(container.clientHeight * dpr));
      setSizeTick((t) => t + 1);
      if (!fittedRef.current && container.clientWidth > 0) {
        fittedRef.current = true;
        fit();
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [fit]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const now = Date.now();
    render(ctx, doc, camera, selection, { width: container.clientWidth, height: container.clientHeight }, {
      guides,
      marquee,
      draft,
      showGrid: grid,
      pageId: page?.id,
      images: imageBitmaps,
      laser: laserRef.current
        .map((p) => ({ x: p.x, y: p.y, alpha: Math.max(0, 1 - (now - p.t) / 900) }))
        .filter((p) => p.alpha > 0),
    });
  }, [doc, camera, selection, guides, marquee, draft, grid, page?.id, sizeTick, imageBitmaps, laserTick]);

  // Wheel: scroll pans (Excalidraw/Miro), Ctrl/Cmd+wheel zooms to cursor.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const screen = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      if (e.ctrlKey || e.metaKey) {
        const step = Math.exp(-e.deltaY * 0.01);
        setCamera(zoomAroundCursor(cameraRef.current, screen, step));
        return;
      }
      const unit = e.deltaMode === 1 ? 16 : 1;
      const dx = (e.shiftKey ? e.deltaY : e.deltaX) * unit;
      const dy = (e.shiftKey ? 0 : e.deltaY) * unit;
      const cam = cameraRef.current;
      setCamera({ ...cam, x: cam.x - dx, y: cam.y - dy });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [setCamera]);

  const screenPt = (e: { clientX: number; clientY: number; currentTarget: EventTarget }): Point => {
    const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const constrainedEnd = (start: Point, end: Point, type: NodeType, shift: boolean): Point => {
    if (!shift) return end;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (type === "line" || type === "arrow") {
      const len = Math.hypot(dx, dy);
      const snapped = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      return { x: start.x + Math.cos(snapped) * len, y: start.y + Math.sin(snapped) * len };
    }
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: start.x + Math.sign(dx || 1) * side, y: start.y + Math.sign(dy || 1) * side };
  };

  const styleNewNode = (node: DesignNode): DesignNode => {
    const s = styleRef.current;
    node.opacity = s.opacity;
    node.rough = s.rough;
    node.fontSize = s.fontSize;
    node.fontFamily = HAND_FONT;
    node.labelColor = s.labelColor;
    if (node.type === "rect" || node.type === "ellipse" || node.type === "diamond") {
      node.fill = s.fill;
      node.fillStyle = s.fillStyle;
      node.stroke = s.stroke;
      node.strokeWidth = s.strokeWidth;
      node.strokeDash = s.strokeDash;
      if (node.type === "rect") node.cornerRadius = s.cornerRadius;
    }
    if (node.type === "line" || node.type === "arrow") {
      node.fill = "";
      node.stroke = s.stroke;
      node.strokeWidth = s.strokeWidth;
      node.strokeDash = s.strokeDash;
    }
    return node;
  };

  const makeSticky = (x: number, y: number, w: number, h: number): DesignNode => {
    const s = styleRef.current;
    const node = createNode("rect", x, y, w, h, "Sticky");
    node.fill = s.fill || "#f0ab9a";
    node.fillStyle = "solid";
    node.stroke = "";
    node.strokeWidth = 0;
    node.cornerRadius = 10;
    node.rough = false;
    node.opacity = s.opacity;
    node.fontSize = s.fontSize;
    node.fontFamily = HAND_FONT;
    node.labelColor = "#1c1010";
    node.shadow = { color: "rgba(0,0,0,0.4)", blur: 14, offsetX: 0, offsetY: 5 };
    node.text = "";
    return node;
  };

  const makeTextNode = (x: number, y: number): DesignNode => {
    const s = styleRef.current;
    const node = createNode("text", x, y, 360, Math.round(s.fontSize * 1.4), defaultNodeName(docRef.current, "text"));
    node.text = "";
    node.fill = s.labelColor;
    node.fontSize = s.fontSize;
    node.fontFamily = HAND_FONT;
    node.opacity = s.opacity;
    return node;
  };

  const startLabelEdit = (node: DesignNode, fresh = false) => {
    setSel([node.id]);
    setTextEdit({ id: node.id, value: node.text ?? "", fresh });
  };

  const commitText = useCallback(() => {
    if (!textEdit) return;
    const found = findNode(docRef.current, textEdit.id);
    setTextEdit(null);
    if (!found) return;
    const value = textEdit.value;
    if (found.node.type === "text" && value.trim() === "") {
      apply(deleteNodes(docRef.current, [textEdit.id]), !textEdit.fresh);
      setSel([]);
      return;
    }
    const patch: Partial<DesignNode> = { text: value };
    if (found.node.type === "text") {
      const fs = found.node.fontSize ?? 20;
      patch.height = Math.max(Math.round(fs * 1.4), value.split("\n").length * Math.round(fs * 1.25) + 8);
    }
    apply(updateNodes(docRef.current, [textEdit.id], patch), !textEdit.fresh);
  }, [apply, setSel, textEdit]);

  const eraseAt = (pt: Point, drag: { pushed: boolean }) => {
    const hit = hitTest(pt, docRef.current, { pageId: page?.id });
    if (!hit) return;
    if (!drag.pushed) {
      pushHistory();
      drag.pushed = true;
    }
    setDoc(deleteNodes(docRef.current, [hit.node.id]));
    setSel(selectionRef.current.filter((id) => id !== hit.node.id));
  };

  const onDown = (e: React.PointerEvent) => {
    (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    const screen = screenPt(e);
    const pt = screenToCanvas(screen, cameraRef.current);
    const d = docRef.current;
    const f = d.pages[0].frames[0];

    if (tool === "hand" || spaceRef.current || e.button === 1 || e.button === 2) {
      dragRef.current = { type: "pan", startScreen: screen, startCamera: cameraRef.current };
      return;
    }
    if (tool === "laser") {
      pushLaser(pt);
      return;
    }
    if (tool === "eraser") {
      const drag = { type: "erase" as const, pushed: false };
      dragRef.current = drag;
      eraseAt(pt, drag);
      return;
    }
    if (tool === "pen") {
      dragRef.current = { type: "pen", points: [pt], frame: f };
      return;
    }
    if (tool === "sticky") {
      dragRef.current = { type: "create", startPt: pt, frame: f, sticky: true };
      return;
    }
    if (tool === "text") {
      const hit = hitTest(pt, d, { pageId: page?.id });
      if (hit && hit.node.type !== "path" && hit.node.type !== "line" && hit.node.type !== "arrow") {
        startLabelEdit(hit.node);
        setTool("select");
        return;
      }
      const node = makeTextNode(pt.x - f.x, pt.y - f.y);
      apply(insertNode(d, f.id, node));
      startLabelEdit(node, true);
      setTool("select");
      return;
    }
    const shapeType = SHAPE_TOOLS[tool];
    if (shapeType) {
      dragRef.current = { type: "create", startPt: pt, frame: f, sticky: false };
      return;
    }

    // select tool
    const selBounds = selectionBounds(absoluteNodes(d, selectionRef.current, page?.id));
    if (selBounds) {
      const handle = handleAtPoint(screen, selBounds, cameraRef.current);
      if (handle) {
        pushHistory();
        const center = { x: selBounds.x + selBounds.width / 2, y: selBounds.y + selBounds.height / 2 };
        dragRef.current = {
          type: "resize",
          handle,
          startPt: pt,
          docAtStart: d,
          bounds: selBounds,
          center,
          angleStart: (Math.atan2(pt.y - center.y, pt.x - center.x) * 180) / Math.PI,
        };
        return;
      }
    }
    const hit = hitTest(pt, d, { pageId: page?.id });
    if (hit) {
      if ((e.ctrlKey || e.metaKey || e.altKey) && hit.node.link) {
        openNodeLink(hit.node.link);
        return;
      }
      let nextSel: string[];
      if (e.shiftKey) {
        nextSel = selectionRef.current.includes(hit.node.id)
          ? selectionRef.current.filter((id) => id !== hit.node.id)
          : [...selectionRef.current, hit.node.id];
      } else if (selectionRef.current.includes(hit.node.id)) {
        nextSel = selectionRef.current;
      } else {
        nextSel = expandSelectionWithGroups(d, [hit.node.id]);
      }
      setSel(nextSel);
      // Moving a bound arrow alone detaches it; shapes keep their arrows.
      const startDoc = stripBindingsForMove(d, nextSel);
      dragRef.current = { type: "move", startPt: pt, docAtStart: startDoc, sel: nextSel, pushed: false };
      return;
    }
    if (!e.shiftKey) setSel([]);
    dragRef.current = { type: "marquee", startPt: pt };
  };

  const onMove = (e: React.PointerEvent) => {
    if (tool === "laser") {
      pushLaser(screenToCanvas(screenPt(e), cameraRef.current));
      return;
    }
    const drag = dragRef.current;
    if (!drag) {
      const canvas = canvasRef.current;
      if (canvas) {
        if (spaceRef.current || tool === "hand") {
          canvas.style.cursor = "grab";
        } else if (tool === "select") {
          const screen = screenPt(e);
          const bounds = selectionBounds(absoluteNodes(docRef.current, selectionRef.current, page?.id));
          const handle = bounds ? handleAtPoint(screen, bounds, cameraRef.current) : null;
          const cursors: Record<string, string> = {
            nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
            n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize", rotate: "grab",
          };
          if (handle) canvas.style.cursor = cursors[handle];
          else {
            const pt = screenToCanvas(screen, cameraRef.current);
            canvas.style.cursor = hitTest(pt, docRef.current, { pageId: page?.id }) ? "move" : "default";
          }
        } else if (tool === "eraser") {
          canvas.style.cursor = "cell";
        } else if (tool === "text") {
          canvas.style.cursor = "text";
        } else {
          canvas.style.cursor = "crosshair";
        }
      }
      return;
    }
    const screen = screenPt(e);
    const pt = screenToCanvas(screen, cameraRef.current);

    switch (drag.type) {
      case "pan":
        setCamera({
          ...drag.startCamera,
          x: drag.startCamera.x + (screen.x - drag.startScreen.x),
          y: drag.startCamera.y + (screen.y - drag.startScreen.y),
        });
        return;
      case "erase":
        eraseAt(pt, drag);
        return;
      case "move": {
        if (!drag.pushed) {
          pushHistory();
          drag.pushed = true;
        }
        let rawDelta = { x: pt.x - drag.startPt.x, y: pt.y - drag.startPt.y };
        if (e.shiftKey) {
          rawDelta = Math.abs(rawDelta.x) >= Math.abs(rawDelta.y) ? { x: rawDelta.x, y: 0 } : { x: 0, y: rawDelta.y };
        }
        const bounds = selectionBounds(absoluteNodes(drag.docAtStart, drag.sel, page?.id));
        let delta = rawDelta;
        if (bounds) {
          const others: Bounds[] = [];
          for (const fr of page.frames) {
            for (const n of fr.nodes) {
              if (drag.sel.includes(n.id) || n.hidden) continue;
              others.push({ x: n.x + fr.x, y: n.y + fr.y, width: n.width, height: n.height });
            }
          }
          const moved = { ...bounds, x: bounds.x + rawDelta.x, y: bounds.y + rawDelta.y };
          const snap = computeSnap(moved, others, 6 / cameraRef.current.zoom);
          delta = { x: rawDelta.x + snap.dx, y: rawDelta.y + snap.dy };
          setGuides(snap.guides);
        }
        setDoc(moveNodes(drag.docAtStart, drag.sel, delta, page?.id));
        return;
      }
      case "resize": {
        if (drag.handle === "rotate") {
          const angleNow = (Math.atan2(pt.y - drag.center.y, pt.x - drag.center.x) * 180) / Math.PI;
          setDoc(rotateNodes(drag.docAtStart, selectionRef.current, drag.center, drag.angleStart, angleNow, page?.id));
        } else {
          setDoc(resizeNodes(drag.docAtStart, selectionRef.current, drag.handle, drag.bounds, drag.startPt, pt, e.shiftKey, page?.id));
        }
        return;
      }
      case "marquee":
        setMarquee(normaliseBox(drag.startPt, pt));
        return;
      case "pen": {
        // Coalesced samples: browsers batch pointer moves; using every
        // sub-sample is what makes the pen track the hand smoothly.
        const native = e.nativeEvent as PointerEvent;
        const samples = native.getCoalescedEvents?.() ?? [native];
        for (const sample of samples) {
          const sp = screenToCanvas(screenPt({ clientX: sample.clientX, clientY: sample.clientY, currentTarget: e.currentTarget }), cameraRef.current);
          const last = drag.points[drag.points.length - 1];
          if (Math.hypot(sp.x - last.x, sp.y - last.y) > 1.2) drag.points.push(sp);
        }
        const draftNode = buildPenDraft(drag.points, drag.frame);
        if (draftNode) {
          draftNode.stroke = styleRef.current.stroke;
          draftNode.strokeWidth = styleRef.current.strokeWidth;
          draftNode.strokeDash = styleRef.current.strokeDash;
          draftNode.opacity = styleRef.current.opacity;
        }
        setDraft(draftNode ? { frameId: drag.frame.id, node: draftNode } : null);
        return;
      }
      case "create": {
        const type: NodeType = drag.sticky ? "rect" : (SHAPE_TOOLS[tool] ?? "rect");
        const end = constrainedEnd(drag.startPt, pt, type, e.shiftKey);
        const box = normaliseBox(drag.startPt, end);
        const node = drag.sticky
          ? makeSticky(box.x - drag.frame.x, box.y - drag.frame.y, Math.max(2, box.width), Math.max(2, box.height))
          : styleNewNode(
              createNode(type, box.x - drag.frame.x, box.y - drag.frame.y, Math.max(1, box.width), Math.max(1, box.height), defaultNodeName(docRef.current, type)),
            );
        if (type === "line" || type === "arrow") {
          node.points = [
            { x: drag.startPt.x - box.x, y: drag.startPt.y - box.y },
            { x: end.x - box.x, y: end.y - box.y },
          ];
        }
        node.rough = false; // crisp while dragging; hand-drawn style lands on release
        setDraft({ frameId: drag.frame.id, node });
        return;
      }
    }
  };

  const onUp = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setGuides([]);
    if (!drag) return;
    const pt = screenToCanvas(screenPt(e), cameraRef.current);

    if (drag.type === "marquee") {
      const box = normaliseBox(drag.startPt, pt);
      setMarquee(null);
      if (box.width > 3 || box.height > 3) {
        setSel(expandSelectionWithGroups(docRef.current, nodesIntersecting(docRef.current, box, page?.id)));
      }
      return;
    }
    if (drag.type === "pen") {
      setDraft(null);
      const node = buildPenNode(drag.points, drag.frame, docRef.current);
      if (node) {
        node.stroke = styleRef.current.stroke;
        node.strokeWidth = styleRef.current.strokeWidth;
        node.strokeDash = styleRef.current.strokeDash;
        node.opacity = styleRef.current.opacity;
        apply(insertNode(docRef.current, drag.frame.id, node));
        setSel([node.id]);
      }
      return; // pen stays active for the next stroke
    }
    if (drag.type === "create") {
      const type: NodeType = drag.sticky ? "rect" : (SHAPE_TOOLS[tool] ?? "rect");
      setDraft(null);
      const end = constrainedEnd(drag.startPt, pt, type, e.shiftKey);
      const box = normaliseBox(drag.startPt, end);
      const clickOnly = box.width < 4 && box.height < 4;
      const defW = drag.sticky ? 200 : type === "arrow" || type === "line" ? 170 : 180;
      const defH = drag.sticky ? 160 : type === "arrow" || type === "line" ? 2 : 110;
      const node = drag.sticky
        ? makeSticky(
            (clickOnly ? drag.startPt.x : box.x) - drag.frame.x,
            (clickOnly ? drag.startPt.y : box.y) - drag.frame.y,
            clickOnly ? defW : Math.max(2, box.width),
            clickOnly ? defH : Math.max(2, box.height),
          )
        : styleNewNode(
            createNode(
              type,
              (clickOnly ? drag.startPt.x : box.x) - drag.frame.x,
              (clickOnly ? drag.startPt.y : box.y) - drag.frame.y,
              clickOnly ? defW : Math.max(2, box.width),
              clickOnly ? defH : Math.max(2, box.height),
              defaultNodeName(docRef.current, type),
            ),
          );
      if ((type === "line" || type === "arrow") && !clickOnly) {
        node.points = [
          { x: drag.startPt.x - box.x, y: drag.startPt.y - box.y },
          { x: end.x - box.x, y: end.y - box.y },
        ];
      }
      if (type === "arrow" || type === "line") {
        // Bind to shapes under either end — the arrow then follows them.
        const startId = bindTargetAt(docRef.current, drag.startPt, node.id);
        const endId = bindTargetAt(docRef.current, clickOnly ? { x: drag.startPt.x + defW, y: drag.startPt.y } : end, node.id);
        if (startId) node.startBinding = startId;
        if (endId && endId !== startId) node.endBinding = endId;
      }
      apply(insertNode(docRef.current, drag.frame.id, node));
      setSel([node.id]);
      setTool("select");
      if (drag.sticky) startLabelEdit(node, true);
      return;
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const pt = screenToCanvas(screenPt(e), cameraRef.current);
    const hit = hitTest(pt, docRef.current, { pageId: page?.id });
    if (hit && hit.node.type !== "path" && hit.node.type !== "line" && hit.node.type !== "arrow") {
      startLabelEdit(hit.node);
      return;
    }
    if (!hit && tool === "select") {
      const f = docRef.current.pages[0].frames[0];
      const node = makeTextNode(pt.x - f.x, pt.y - f.y);
      apply(insertNode(docRef.current, f.id, node));
      startLabelEdit(node, true);
    }
  };

  // ---- doc operations ----
  const patchSelection = useCallback(
    (patch: Partial<DesignNode>) => {
      if (selectionRef.current.length === 0) return;
      pushBurst();
      setDoc(updateNodes(docRef.current, selectionRef.current, patch));
    },
    [pushBurst, setDoc],
  );
  const deleteSelection = useCallback(() => {
    if (selectionRef.current.length === 0) return;
    apply(deleteNodes(docRef.current, selectionRef.current));
    setSel([]);
  }, [apply, setSel]);

  const remapCloneBindings = (next: DesignFile, idMap: Map<string, string>): DesignFile => {
    for (const p of next.pages)
      for (const fr of p.frames)
        for (const n of fr.nodes) {
          if (![...idMap.values()].includes(n.id)) continue;
          n.startBinding = n.startBinding ? idMap.get(n.startBinding) : undefined;
          n.endBinding = n.endBinding ? idMap.get(n.endBinding) : undefined;
        }
    return next;
  };

  const duplicateSelection = useCallback(() => {
    if (selectionRef.current.length === 0) return;
    const { doc: next, newIds } = duplicateNodes(docRef.current, selectionRef.current);
    const idMap = new Map(selectionRef.current.map((id, i) => [id, newIds[i]]));
    apply(remapCloneBindings(next, idMap));
    setSel(newIds);
  }, [apply, setSel]);

  const copySelection = useCallback(() => {
    const nodes = selectionRef.current
      .map((id) => findNode(docRef.current, id)?.node)
      .filter((n): n is DesignNode => !!n)
      .map((n) => structuredClone(n));
    if (nodes.length === 0) return;
    clipboardRef.current = nodes;
    pasteCountRef.current = 0;
    try {
      navigator.clipboard?.writeText(JSON.stringify({ codeveenWhiteboard: 1, nodes })).catch(() => {});
    } catch {
      /* internal clipboard still works */
    }
    flashStatus(`Copied ${nodes.length} shape${nodes.length === 1 ? "" : "s"}`);
  }, [flashStatus]);

  const pasteClipboard = useCallback(async () => {
    let nodes = clipboardRef.current;
    if (nodes.length === 0) {
      try {
        const raw = await navigator.clipboard?.readText();
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed?.codeveenWhiteboard === 1 && Array.isArray(parsed.nodes)) nodes = parsed.nodes;
      } catch {
        /* nothing pasteable */
      }
    }
    if (!nodes || nodes.length === 0) return;
    pasteCountRef.current += 1;
    const offset = 28 * pasteCountRef.current;
    const idMap = new Map<string, string>();
    const groupMap = new Map<string, string>();
    const clones = nodes.map((n) => {
      const copy: DesignNode = structuredClone(n);
      const oldId = copy.id;
      copy.id = newId(copy.type);
      idMap.set(oldId, copy.id);
      copy.x += offset;
      copy.y += offset;
      if (copy.groupId) {
        if (!groupMap.has(copy.groupId)) groupMap.set(copy.groupId, "group-" + copy.id.slice(-8));
        copy.groupId = groupMap.get(copy.groupId);
      }
      return copy;
    });
    for (const c of clones) {
      c.startBinding = c.startBinding ? idMap.get(c.startBinding) : undefined;
      c.endBinding = c.endBinding ? idMap.get(c.endBinding) : undefined;
    }
    const next: DesignFile = structuredClone(docRef.current);
    next.pages[0].frames[0].nodes.push(...clones);
    apply(next);
    setSel(clones.map((c) => c.id));
    setTool("select");
  }, [apply, setSel]);

  const undo = useCallback(() => {
    const prev = historyRef.current.undo(docRef.current);
    if (prev) {
      setDoc(prev);
      setSel(selectionRef.current.filter((id) => findNode(prev, id)));
      setHistTick((t) => t + 1);
    }
  }, [setDoc, setSel]);
  const redo = useCallback(() => {
    const next = historyRef.current.redo(docRef.current);
    if (next) {
      setDoc(next);
      setHistTick((t) => t + 1);
    }
  }, [setDoc]);

  const zoomBy = useCallback(
    (factor: number) => {
      const container = containerRef.current;
      if (!container) return;
      setCamera(zoomAroundCursor(cameraRef.current, { x: container.clientWidth / 2, y: container.clientHeight / 2 }, factor));
    },
    [setCamera],
  );

  /** Explicit starter: a small clean flow diagram at the viewport
   *  centre. Boards open blank — this only runs when asked. */
  const insertStarter = () => {
    const container = containerRef.current;
    const cam = cameraRef.current;
    const center = container
      ? screenToCanvas({ x: container.clientWidth / 2, y: container.clientHeight / 2 }, cam)
      : { x: 0, y: 0 };
    const f = docRef.current.pages[0].frames[0];
    const mk = (label: string, dx: number, fill: string) => {
      const n = styleNewNode(createNode("rect", center.x + dx - f.x, center.y - 55 - f.y, 180, 110, label));
      n.fill = fill;
      n.text = label;
      return n;
    };
    const a = mk("Start", -320, "rgba(228,90,58,0.18)");
    const b = mk("Build", -90, "rgba(78,201,176,0.16)");
    const c = mk("Ship", 140, "rgba(167,139,250,0.16)");
    const arrow = (from: DesignNode, to: DesignNode) => {
      const x1 = from.x + from.width;
      const y = from.y + from.height / 2;
      const x2 = to.x;
      const n = styleNewNode(createNode("arrow", x1, y - 1, Math.max(2, x2 - x1), 2, "Arrow"));
      n.points = [
        { x: 0, y: 1 },
        { x: x2 - x1, y: 1 },
      ];
      n.startBinding = from.id;
      n.endBinding = to.id;
      return n;
    };
    const next: DesignFile = structuredClone(docRef.current);
    next.pages[0].frames[0].nodes.push(a, b, c, arrow(a, b), arrow(b, c));
    apply(next);
    setSel([a.id, b.id, c.id]);
    setMenuOpen(false);
    flashStatus("Starter diagram added — double-click a box to rename it");
  };

  const clearBoard = () => {
    const next = defaultDoc(name);
    next.id = docRef.current.id;
    apply(next);
    setSel([]);
    setConfirmClear(false);
    setMenuOpen(false);
    flashStatus("Board cleared — Ctrl+Z brings it back");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
      if (e.key === " " && !typing) {
        spaceRef.current = true;
        setSpaceDown(true);
        e.preventDefault();
        return;
      }
      if (typing) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "z" && !e.shiftKey) { e.preventDefault(); undo(); return; }
      if (mod && (key === "y" || (key === "z" && e.shiftKey))) { e.preventDefault(); redo(); return; }
      if (mod && key === "s") { e.preventDefault(); save(); return; }
      if (mod && key === "d") { e.preventDefault(); duplicateSelection(); return; }
      if (mod && key === "c") { e.preventDefault(); copySelection(); return; }
      if (mod && key === "x") { e.preventDefault(); copySelection(); deleteSelection(); return; }
      if (mod && key === "v") { e.preventDefault(); pasteClipboard(); return; }
      if (mod && key === "a") {
        e.preventDefault();
        setSel(docRef.current.pages[0].frames[0].nodes.filter((n) => !n.hidden).map((n) => n.id));
        return;
      }
      if (mod && key === "g" && !e.shiftKey) {
        e.preventDefault();
        apply(groupNodes(docRef.current, selectionRef.current).doc);
        return;
      }
      if (mod && key === "g" && e.shiftKey) {
        e.preventDefault();
        apply(ungroupNodes(docRef.current, selectionRef.current));
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSelection(); return; }
      if (e.key === "Escape") { setSel([]); setTool("select"); setMenuOpen(false); return; }
      if ((e.key === "Enter" || e.key === "F2") && selectionRef.current.length === 1) {
        const found = findNode(docRef.current, selectionRef.current[0]);
        if (found && found.node.type !== "path" && found.node.type !== "line" && found.node.type !== "arrow") {
          e.preventDefault();
          startLabelEdit(found.node);
          return;
        }
      }
      if (e.key.startsWith("Arrow")) {
        if (selectionRef.current.length === 0) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const delta = {
          x: e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0,
          y: e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0,
        };
        pushBurst();
        setDoc(moveNodes(docRef.current, selectionRef.current, delta, page?.id));
        return;
      }
      if (e.key === "+" || e.key === "=") { zoomBy(1.2); return; }
      if (e.key === "-" || e.key === "_") { zoomBy(1 / 1.2); return; }
      if (e.key === "0") { fit(); return; }
      if (e.key === "1") {
        const c = containerRef.current;
        if (c) setCamera(zoomAroundCursor(cameraRef.current, { x: c.clientWidth / 2, y: c.clientHeight / 2 }, 1 / cameraRef.current.zoom));
        return;
      }
      const tools: Record<string, DrawTool> = {
        v: "select", h: "hand", r: "rect", o: "ellipse", d: "diamond", g: "triangle", s: "star",
        l: "line", a: "arrow", t: "text", p: "pen", n: "sticky", e: "eraser", k: "laser",
      };
      const t = tools[key];
      if (t && !mod) setTool(t);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") {
        spaceRef.current = false;
        setSpaceDown(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [apply, copySelection, deleteSelection, duplicateSelection, fit, page?.id, pasteClipboard, pushBurst, redo, save, setCamera, setDoc, setSel, undo, zoomBy]);

  // ---- style panel wiring ----
  const selectedNodes = useMemo(
    () =>
      selection
        .map((id) => findNode(doc, id)?.node)
        .filter((n): n is DesignNode => !!n),
    [doc, selection],
  );
  const firstSel = selectedNodes[0];
  const panelStyle: BoardStyle = firstSel
    ? {
        stroke: firstSel.stroke || style.stroke,
        fill: firstSel.fill ?? "",
        fillStyle: firstSel.fillStyle ?? "solid",
        strokeWidth: firstSel.strokeWidth || 2.5,
        strokeDash: firstSel.strokeDash,
        rough: firstSel.rough !== false,
        cornerRadius: firstSel.cornerRadius,
        opacity: firstSel.opacity,
        fontSize: firstSel.fontSize ?? 20,
        labelColor: firstSel.labelColor || (firstSel.type === "text" ? firstSel.fill : style.labelColor),
      }
    : style;

  const onStyle = (patch: Partial<BoardStyle>) => {
    const nextStyle = { ...styleRef.current, ...patch };
    styleRef.current = nextStyle;
    setStyle(nextStyle);
    if (selectionRef.current.length === 0) return;
    const allText = selectedNodes.length > 0 && selectedNodes.every((n) => n.type === "text");
    const np: Partial<DesignNode> = {};
    if (patch.stroke !== undefined) {
      if (allText) np.fill = patch.stroke;
      else {
        np.stroke = patch.stroke;
        np.strokeWidth = patch.strokeWidth ?? (firstSel?.strokeWidth || 2.5);
      }
    }
    if (patch.fill !== undefined && !allText) np.fill = patch.fill;
    if (patch.fillStyle !== undefined) np.fillStyle = patch.fillStyle;
    if (patch.strokeWidth !== undefined && patch.stroke === undefined) np.strokeWidth = patch.strokeWidth;
    if (patch.strokeDash !== undefined || "strokeDash" in patch) np.strokeDash = patch.strokeDash;
    if (patch.rough !== undefined) np.rough = patch.rough;
    if (patch.cornerRadius !== undefined) np.cornerRadius = patch.cornerRadius;
    if (patch.opacity !== undefined) np.opacity = patch.opacity;
    if (patch.fontSize !== undefined) np.fontSize = patch.fontSize;
    if (patch.labelColor !== undefined) {
      if (allText) np.fill = patch.labelColor;
      else np.labelColor = patch.labelColor;
    }
    if (Object.keys(np).length > 0) patchSelection(np);
  };

  useEffect(() => {
    if (selection.length === 1 && files.length === 0 && onLoadFiles) {
      void onLoadFiles();
    }
  }, [selection.length, files.length, onLoadFiles]);

  const singleArrow =
    selection.length === 1 && (selectedNodes[0]?.type === "arrow" || selectedNodes[0]?.type === "line")
      ? selectedNodes[0]
      : null;
  const showStylePanel =
    selection.length > 0 ||
    ["rect", "diamond", "ellipse", "triangle", "star", "arrow", "line", "pen", "text", "sticky"].includes(tool);
  const showFill =
    tool === "sticky" ||
    ["rect", "diamond", "ellipse", "triangle", "star"].includes(tool) ||
    selectedNodes.some((n) => ["rect", "ellipse", "diamond", "triangle", "star"].includes(n.type));
  const showText =
    ["text", "sticky", "rect", "diamond", "ellipse", "triangle"].includes(tool) ||
    selectedNodes.some((n) => ["text", "rect", "ellipse", "diamond", "triangle", "star"].includes(n.type));

  const editBounds = textEdit ? nodeAbsBounds(doc, textEdit.id)?.bounds : null;
  const editScreen = editBounds
    ? canvasToScreen({ x: editBounds.x, y: editBounds.y }, camera)
    : null;
  const editNode = textEdit ? findNode(doc, textEdit.id)?.node : null;

  if (!page || !frame) return null;

  return (
    <div className="relative flex min-w-0 flex-1 flex-col bg-[#0F1115]">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void insertImageFile(f);
        }}
      />
      <input
        ref={jsonInputRef}
        type="file"
        accept="application/json,.drawing.json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void uploadBoardJson(f);
        }}
      />
      <div
        ref={containerRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        onContextMenu={(e) => e.preventDefault()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
          if (files.length === 0) return;
          const pt = screenToCanvas(screenPt(e), cameraRef.current);
          files.forEach((f, i) => void insertImageFile(f, { x: pt.x + i * 24, y: pt.y + i * 24 }));
        }}
      >
        <canvas
          ref={canvasRef}
          className={`h-full w-full touch-none ${spaceDown || tool === "hand" ? "cursor-grab" : tool === "select" ? "cursor-default" : tool === "text" ? "cursor-text" : tool === "eraser" ? "cursor-cell" : "cursor-crosshair"}`}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerLeave={() => { dragRef.current = null; setGuides([]); }}
          onDoubleClick={onDoubleClick}
        />

        {nodeCount === 0 && !textEdit && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <div className="text-center">
              <div className="mb-2 text-[15px] font-semibold text-muted">Blank board</div>
              <div className="text-[12px] leading-relaxed text-faint">
                Press <b className="text-muted">R</b> and drag for a box · double-click it to write inside
                <br />
                <b className="text-muted">A</b> arrow (drop it on a shape — it stays attached) · <b className="text-muted">N</b> sticky · <b className="text-muted">P</b> pen
                <br />
                Scroll pans · Ctrl+scroll zooms · Space-drag pans
              </div>
            </div>
          </div>
        )}

        {textEdit && editScreen && editBounds && (
          <textarea
            autoFocus
            value={textEdit.value}
            placeholder="Type…"
            onChange={(e) => setTextEdit({ ...textEdit, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commitText(); }
              if (e.key === "Escape") setTextEdit(null);
              e.stopPropagation();
            }}
            onBlur={commitText}
            className="absolute resize-none rounded-[8px] border border-dashed border-amber/70 bg-[#0F1115]/85 px-2 py-1.5 text-center text-ink outline-none"
            style={{
              left: Math.max(
                4,
                editScreen.x + (editBounds.width * camera.zoom - Math.max(180, editBounds.width * camera.zoom)) / 2,
              ),
              top: Math.max(4, editScreen.y),
              width: Math.max(180, editBounds.width * camera.zoom),
              height: Math.max(
                44,
                editBounds.height * camera.zoom,
                textEdit.value.split("\n").length * Math.max(13, (editNode?.fontSize ?? 20) * camera.zoom) * 1.25 + 18,
              ),
              fontFamily: HAND_FONT,
              fontSize: Math.max(13, Math.min(40, (editNode?.fontSize ?? 20) * camera.zoom)),
              lineHeight: 1.25,
            }}
          />
        )}

        {/* Top-left: board menu */}
        <div className="absolute left-3 top-3 z-20">
          <button
            onClick={() => setMenuOpen((o) => !o)}
            className="flex items-center gap-2 rounded-[9px] border border-line bg-panel/95 px-3 py-2 text-[12px] font-medium text-ink shadow-xl backdrop-blur hover:bg-panel2"
          >
            <span className="text-amber2"><Icon d={ICONS.drawing} size={13} /></span>
            <span className="max-w-[160px] truncate font-mono">{name}</span>
            <span className="text-faint">{dirty ? "●" : "▾"}</span>
          </button>
          {menuOpen && (
            <div className="mt-1.5 w-[248px] rounded-[10px] border border-line bg-panel p-2.5 shadow-2xl">
              <label className="mb-1 block text-[10px] font-semibold tracking-[0.08em] text-faint">BOARD NAME</label>
              <div className="mb-2 flex gap-1">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && save()}
                  className="min-w-0 flex-1 rounded-[7px] border border-line bg-panel2 px-2 py-1.5 font-mono text-[12px] outline-none focus:border-amber/40"
                />
                <button onClick={() => save()} className="flex-none rounded-[7px] bg-amber px-2.5 py-1.5 text-[11.5px] font-semibold text-amber-ink">
                  Save
                </button>
              </div>
              <button
                onClick={() => { loadDoc(defaultDoc("untitled"), "untitled", false); setMenuOpen(false); }}
                className="mb-2 w-full rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-left text-[12px] text-muted hover:text-ink"
              >
                + New blank board
              </button>
                <button
                  onClick={() => { void mapGraphToCanvas(); }}
                  className="mb-2 w-full rounded-[7px] border border-amber/35 bg-amber/10 px-2 py-1.5 text-left text-[12px] font-medium text-amber2 hover:bg-amber/15"
                >
                  ◈ Map codebase graph → canvas
                </button>
                <button
                  onClick={insertStarter}
                  className="mb-2 w-full rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-left text-[12px] text-muted hover:text-ink"
                >
                  Insert starter diagram
                </button>
              <label className="mb-1 block text-[10px] font-semibold tracking-[0.08em] text-faint">OPEN BOARD</label>
              <div className="mb-2 max-h-[140px] overflow-y-auto">
                {drawings.map((d) => (
                  <button
                    key={d.name}
                    onClick={() => load(d.name)}
                    className={`flex w-full items-center gap-2 rounded-[6px] px-2 py-1 text-left text-[12px] ${name === d.name ? "bg-panel3 text-ink" : "text-muted hover:bg-panel2 hover:text-ink"}`}
                  >
                    <span className="truncate font-mono">{d.name}</span>
                  </button>
                ))}
                {drawings.length === 0 && <div className="px-2 py-1 text-[11.5px] text-faint">No saved boards yet.</div>}
              </div>
              <div className="grid grid-cols-3 gap-1">
                <button type="button" onClick={exportPng} className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11px] text-muted hover:text-ink">PNG</button>
                <button type="button" onClick={exportSvg} className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11px] text-muted hover:text-ink">SVG</button>
                <button
                  type="button"
                  onClick={() => {
                    const mmd = designToMermaid(docRef.current);
                    void navigator.clipboard?.writeText(mmd).then(() => {
                      toast.success("Mermaid flowchart copied to clipboard.");
                      flashStatus("Copied Mermaid to clipboard");
                      setMenuOpen(false);
                    }).catch(() => {
                      flashStatus("Clipboard unavailable");
                    });
                  }}
                  className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11px] text-muted hover:text-amber2"
                >
                  Mermaid
                </button>
              </div>
              <div className="mt-1 grid grid-cols-3 gap-1">
                <button type="button" onClick={() => void copyPngToClipboard()} className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11px] text-muted hover:text-ink">Copy PNG</button>
                <button type="button" onClick={downloadBoardJson} className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11px] text-muted hover:text-ink">Save JSON</button>
                <button type="button" onClick={() => jsonInputRef.current?.click()} className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11px] text-muted hover:text-ink">Open JSON</button>
              </div>
              <button
                type="button"
                onClick={() => imageInputRef.current?.click()}
                className="mt-1 w-full rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-left text-[12px] text-muted hover:text-ink"
              >
                Insert image… <span className="text-faint">(or drop / paste one)</span>
              </button>
              {confirmClear ? (
                <button onClick={clearBoard} className="mt-1.5 w-full rounded-[7px] border border-red/40 bg-red/15 px-2 py-1.5 text-[11.5px] font-semibold text-red">
                  Really clear? Ctrl+Z undoes
                </button>
              ) : (
                <button onClick={() => setConfirmClear(true)} className="mt-1.5 w-full rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11.5px] text-muted hover:text-red">
                  Clear board
                </button>
              )}
              <div className="mt-2.5 border-t border-line pt-2 text-[10.5px] leading-relaxed text-faint">
                V select · R box · D diamond · O ellipse · G triangle · S star · A arrow · P pen · T text · N sticky · E eraser · K laser
                <br />
                Ctrl+C/V copy/paste · Ctrl+D duplicate · Ctrl+A all · 0 fit · 1 = 100%
                <br />
                Boards autosave to drawings/&lt;name&gt;.json
              </div>
            </div>
          )}
        </div>

        {/* Top-centre: tools */}
        <div className="absolute left-1/2 top-3 z-20 -translate-x-1/2">
          <DrawingToolbar tool={tool} setTool={setTool} />
        </div>

        {/* Top-right: history + save state */}
        <div className="absolute right-3 top-3 z-20 flex items-center gap-1.5">
          <div className="flex gap-0.5 rounded-[9px] border border-line bg-panel/95 p-1 shadow-xl backdrop-blur">
            <button title="Undo (Ctrl+Z)" disabled={!historyRef.current.canUndo} onClick={undo} className="flex h-[28px] w-[30px] items-center justify-center rounded-[6px] text-muted hover:bg-panel3 hover:text-ink disabled:opacity-35">
              <Icon d={ICONS.undo} size={13} />
            </button>
            <button title="Redo (Ctrl+Shift+Z)" disabled={!historyRef.current.canRedo} onClick={redo} className="flex h-[28px] w-[30px] items-center justify-center rounded-[6px] text-muted hover:bg-panel3 hover:text-ink disabled:opacity-35">
              <span className="inline-block -scale-x-100"><Icon d={ICONS.undo} size={13} /></span>
            </button>
          </div>
          <button
            onClick={() => void askAgentAboutDrawing()}
            title="Export PNG+SVG and ask the selected agent about this drawing"
            className="rounded-[9px] border border-amber/40 bg-amber/15 px-3 py-2 text-[12px] font-semibold text-amber2 shadow-xl backdrop-blur hover:bg-amber/25"
          >
            Ask agent →
          </button>
          <button
            onClick={() => setLayersOpen((o) => !o)}
            title="Toggle layers panel"
            className={`rounded-[9px] border px-3 py-2 text-[12px] shadow-xl backdrop-blur ${layersOpen ? "border-amber/40 bg-amber/10 text-amber2" : "border-line bg-panel/95 text-muted hover:text-ink"}`}
          >
            Layers
          </button>
          <button
            onClick={exportPng}
            className="rounded-[9px] border border-line bg-panel/95 px-3 py-2 text-[12px] text-muted shadow-xl backdrop-blur hover:text-ink"
          >
            PNG
          </button>
          <span className="rounded-[9px] border border-line bg-panel/95 px-3 py-2 text-[11.5px] text-muted shadow-xl backdrop-blur">
            {dirty
              ? "Saving…"
              : lastSavedAt
                ? `Saved ${lastSavedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
                : "Autosaves"}
          </span>
        </div>

        {/* Right: layers panel (Stage 2) */}
        {layersOpen && (
          <div className="absolute right-3 top-[64px] z-20 w-[232px] rounded-[11px] border border-line bg-panel/95 p-2.5 shadow-xl backdrop-blur" data-testid="layers-panel">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="text-[11px] font-semibold tracking-[0.08em] text-faint">LAYERS</span>
              <span className="text-[10.5px] text-faint">top = front</span>
              <span className="ml-auto text-[10.5px] text-faint">{doc.pages.flatMap((pg) => pg.frames.flatMap((f) => f.nodes)).length} shapes</span>
            </div>
            <div className="flex max-h-[320px] flex-col gap-0.5 overflow-y-auto">
              {doc.pages.flatMap((pg) => pg.frames.flatMap((f) => f.nodes)).slice().reverse().map((n) => (
                <div
                  key={n.id}
                  onClick={() => setSelection([n.id])}
                  className={`flex items-center gap-1 rounded-[7px] px-1.5 py-1 text-[11.5px] ${selection.includes(n.id) ? "bg-amber/15 text-ink" : "text-muted hover:bg-panel2"} ${n.hidden ? "opacity-45" : ""}`}
                >
                  <span className="min-w-0 flex-1 truncate" title={n.name || n.type}>{n.name || n.text?.slice(0, 24) || n.type}</span>
                  <button
                    title={n.hidden ? "Show layer" : "Hide layer"}
                    onClick={(e) => { e.stopPropagation(); apply(updateNodes(docRef.current, [n.id], { hidden: !n.hidden })); }}
                    className="flex-none rounded-[5px] border border-line bg-panel2 px-1 py-px text-[10px]"
                  >{n.hidden ? "show" : "hide"}</button>
                  <button
                    title={n.locked ? "Unlock layer" : "Lock layer"}
                    onClick={(e) => { e.stopPropagation(); apply(updateNodes(docRef.current, [n.id], { locked: !n.locked })); }}
                    className={`flex-none rounded-[5px] border px-1 py-px text-[10px] ${n.locked ? "border-amber/50 bg-amber/15 text-amber2" : "border-line bg-panel2"}`}
                  >{n.locked ? "locked" : "lock"}</button>
                  <button
                    title="Bring forward"
                    onClick={(e) => { e.stopPropagation(); apply(reorderNodes(docRef.current, [n.id], "forward")); }}
                    className="flex-none rounded-[5px] border border-line bg-panel2 px-1 py-px text-[10px]"
                  >↑</button>
                  <button
                    title="Send backward"
                    onClick={(e) => { e.stopPropagation(); apply(reorderNodes(docRef.current, [n.id], "backward")); }}
                    className="flex-none rounded-[5px] border border-line bg-panel2 px-1 py-px text-[10px]"
                  >↓</button>
                </div>
              ))}
              {doc.pages.flatMap((pg) => pg.frames.flatMap((f) => f.nodes)).length === 0 && (
                <div className="px-1 py-2 text-[11.5px] text-faint">No shapes yet — draw something.</div>
              )}
            </div>
            {exportInfo && <div className="mt-1.5 break-all rounded-[7px] border border-green/30 bg-green/5 px-2 py-1.5 font-mono text-[10px] text-green">{exportInfo}</div>}
          </div>
        )}

        {/* Left: style panel */}
        {showStylePanel && (
          <div className="absolute left-3 top-[64px] z-20">
            <StylePanel
              style={panelStyle}
              onStyle={onStyle}
              selectionCount={selection.length}
              showFill={showFill}
              showText={showText}
              onDuplicate={duplicateSelection}
              onDelete={deleteSelection}
              onFront={() => apply(reorderNodes(docRef.current, selectionRef.current, "front"))}
              onBack={() => apply(reorderNodes(docRef.current, selectionRef.current, "back"))}
              onGroup={() => apply(groupNodes(docRef.current, selectionRef.current).doc)}
              onUngroup={() => apply(ungroupNodes(docRef.current, selectionRef.current))}
              onAddLabel={() => {
                const found = selectionRef.current.length === 1 ? findNode(docRef.current, selectionRef.current[0]) : null;
                if (found) startLabelEdit(found.node);
              }}
              onAlign={(edge) => apply(alignNodes(docRef.current, selectionRef.current, edge))}
              onDistribute={(axis) => apply(distributeNodes(docRef.current, selectionRef.current, axis))}
              onFlip={(axis) => apply(flipNodes(docRef.current, selectionRef.current, axis, page?.id))}
              arrowKind={singleArrow?.arrowKind}
              headStart={singleArrow?.headStart}
              headEnd={singleArrow?.headEnd}
              onArrowPatch={
                singleArrow
                  ? (patch) => {
                      let next: Partial<DesignNode> = patch;
                      // A 2-point "curved" arrow renders straight (the
                      // curve needs a control point) — insert a
                      // midpoint bowed perpendicular to the line.
                      if (patch.arrowKind === "curved" && singleArrow.points && singleArrow.points.length === 2) {
                        const [a, b] = singleArrow.points;
                        const dx = b.x - a.x;
                        const dy = b.y - a.y;
                        const len = Math.hypot(dx, dy) || 1;
                        const bow = Math.min(60, len * 0.22);
                        next = {
                          ...patch,
                          points: [a, { x: (a.x + b.x) / 2 - (dy / len) * bow, y: (a.y + b.y) / 2 + (dx / len) * bow }, b],
                        };
                      }
                      apply(updateNodes(docRef.current, [singleArrow.id], next));
                    }
                  : undefined
              }
              selectedLink={selection.length === 1 ? firstSel?.link : undefined}
              files={files}
              threads={threads}
              onSetLink={(link) => patchSelection({ link })}
              onOpenLink={openNodeLink}
            />
          </div>
        )}

        {/* Bottom-left: zoom */}
        <div className="absolute bottom-3 left-3 z-20 flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-[9px] border border-line bg-panel/95 p-1 shadow-xl backdrop-blur">
            <button title="Zoom out" onClick={() => zoomBy(1 / 1.2)} className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px] text-muted hover:bg-panel3 hover:text-ink">−</button>
            <button
              title="Reset to 100%"
              onClick={() => {
                const c = containerRef.current;
                if (c) setCamera(zoomAroundCursor(cameraRef.current, { x: c.clientWidth / 2, y: c.clientHeight / 2 }, 1 / cameraRef.current.zoom));
              }}
              className="w-[48px] text-center font-mono text-[11px] text-muted hover:text-ink"
            >
              {Math.round(camera.zoom * 100)}%
            </button>
            <button title="Zoom in" onClick={() => zoomBy(1.2)} className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px] text-muted hover:bg-panel3 hover:text-ink">+</button>
          </div>
          <button onClick={fit} className="rounded-[9px] border border-line bg-panel/95 px-2.5 py-1.5 text-[11.5px] text-muted shadow-xl backdrop-blur hover:text-ink">
            Fit
          </button>
          <button
            onClick={() => setGrid((g) => !g)}
            className={`rounded-[9px] border px-2.5 py-1.5 text-[11.5px] shadow-xl backdrop-blur ${grid ? "border-amber/40 bg-panel/95 text-amber2" : "border-line bg-panel/95 text-muted"}`}
          >
            Grid
          </button>
        </div>

        {/* Bottom-right: status + hint */}
        <div className="absolute bottom-3 right-3 z-20 flex items-center gap-2">
          {status && (
            <span className="rounded-[9px] border border-amber/40 bg-panel/95 px-3 py-1.5 text-[11.5px] text-amber2 shadow-xl backdrop-blur">
              {status}
            </span>
          )}
          <span className="hidden rounded-[9px] border border-line bg-panel/95 px-3 py-1.5 text-[11px] text-faint shadow-xl backdrop-blur lg:block">
            {nodeCount} shapes · {selection.length > 0 ? `${selection.length} selected` : "double-click a shape to write in it"}
          </span>
        </div>
      </div>
    </div>
  );
}
