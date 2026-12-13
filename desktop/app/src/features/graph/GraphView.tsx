// Graph — Obsidian's model for code: a live force simulation over
// real nodes (files/notes/threads) and edges (imports/links/mentions)
// from the Rust graph service. Canvas-rendered at devicePixelRatio,
// fills its container, fit-to-view on load, zoom-to-cursor, drag
// nodes, hover a node to light its neighborhood. Click opens the node;
// Local mode shows one node's neighborhood.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ICONS, Icon } from "../../shared/icons";
import * as api from "../../services/tauri";
import type { GraphData, GraphNode } from "../../shared/types";

type Pt = { x: number; y: number };
type Kind = GraphNode["kind"];

const COLORS: Record<Kind, string> = {
  file: "#60a5fa",
  note: "#34d399",
  thread: "#e45a3a",
  drawing: "#e879f9",
  project: "#f4f4f7",
};

const BG = "#08080d";
const MAX_NODES = 600;

interface SimNode {
  id: string;
  node: GraphNode;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  degree: number;
  fx: number | null;
  fy: number | null;
}

interface SimEdge {
  a: SimNode;
  b: SimNode;
  kind: string;
}

function radiusFor(degree: number): number {
  return 3 + Math.min(9, Math.sqrt(degree) * 1.9);
}

/** Connected components, largest first. */
function components(nodes: GraphNode[], edges: { src: string; dst: string }[]): string[][] {
  const adj = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    adj.get(e.src)?.push(e.dst);
    adj.get(e.dst)?.push(e.src);
  }
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    const comp: string[] = [];
    const stack = [n.id];
    seen.add(n.id);
    while (stack.length) {
      const id = stack.pop()!;
      comp.push(id);
      for (const nb of adj.get(id) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          stack.push(nb);
        }
      }
    }
    out.push(comp);
  }
  return out.sort((a, b) => b.length - a.length);
}

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/**
 * Build sim nodes. Existing positions are kept (warm start when
 * filters change); new nodes seed on a golden spiral inside their
 * component, and each extra component gets its own centre on a ring
 * so disconnected clusters never pile onto the middle.
 */
function buildSim(
  data: GraphData,
  prev: Map<string, SimNode>,
): { nodes: SimNode[]; edges: SimEdge[]; byId: Map<string, SimNode> } {
  const degree = new Map<string, number>();
  for (const e of data.edges) {
    degree.set(e.src, (degree.get(e.src) || 0) + 1);
    degree.set(e.dst, (degree.get(e.dst) || 0) + 1);
  }
  const byId = new Map<string, SimNode>();
  const comps = components(data.nodes, data.edges);
  const nodeById = new Map(data.nodes.map((n) => [n.id, n]));
  comps.forEach((comp, ci) => {
    const ringR = ci === 0 ? 0 : 260 + ci * 90;
    const ca = ci * GOLDEN * 3;
    const cx = Math.cos(ca) * ringR;
    const cy = Math.sin(ca) * ringR;
    // Highest-degree nodes seed closest to the component centre.
    const ordered = [...comp].sort((a, b) => (degree.get(b) || 0) - (degree.get(a) || 0));
    ordered.forEach((id, i) => {
      const old = prev.get(id);
      const d = degree.get(id) || 0;
      if (old) {
        old.node = nodeById.get(id)!;
        old.degree = d;
        old.r = radiusFor(d);
        byId.set(id, old);
        return;
      }
      const rr = 16 * Math.sqrt(i + 0.5);
      const a = i * GOLDEN;
      byId.set(id, {
        id,
        node: nodeById.get(id)!,
        x: cx + Math.cos(a) * rr,
        y: cy + Math.sin(a) * rr,
        vx: 0,
        vy: 0,
        r: radiusFor(d),
        degree: d,
        fx: null,
        fy: null,
      });
    });
  });
  const edges: SimEdge[] = [];
  for (const e of data.edges) {
    const a = byId.get(e.src);
    const b = byId.get(e.dst);
    if (a && b && a !== b) edges.push({ a, b, kind: e.kind });
  }
  return { nodes: [...byId.values()], edges, byId };
}

/** One simulation tick: repulsion + link springs + centring + collision. */
function tickSim(nodes: SimNode[], edges: SimEdge[], alpha: number): void {
  const n = nodes.length;
  // Repulsion (all pairs; a few hundred nodes is cheap).
  for (let i = 0; i < n; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < n; j++) {
      const b = nodes[j];
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 0.01) {
        dx = (Math.random() - 0.5) * 0.1;
        dy = (Math.random() - 0.5) * 0.1;
        d2 = dx * dx + dy * dy + 0.01;
      }
      const d = Math.sqrt(d2);
      const charge = 4600 * alpha;
      const f = Math.min(charge / d2, 3.2);
      const ux = (dx / d) * f;
      const uy = (dy / d) * f;
      a.vx += ux;
      a.vy += uy;
      b.vx -= ux;
      b.vy -= uy;
      // Collision: keep circles from overlapping.
      const minD = a.r + b.r + 6;
      if (d < minD) {
        const push = ((minD - d) / d) * 0.5;
        a.vx += dx * push * 0.4;
        a.vy += dy * push * 0.4;
        b.vx -= dx * push * 0.4;
        b.vy -= dy * push * 0.4;
      }
    }
  }
  // Link springs.
  for (const e of edges) {
    const dx = e.b.x - e.a.x;
    const dy = e.b.y - e.a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const rest = 80 + Math.min(e.a.degree + e.b.degree, 12) * 3.5;
    const f = ((d - rest) / d) * 0.055 * alpha;
    e.a.vx += dx * f;
    e.a.vy += dy * f;
    e.b.vx -= dx * f;
    e.b.vy -= dy * f;
  }
  // Weak centring + integrate with friction.
  for (const s of nodes) {
    s.vx += -s.x * 0.0045 * alpha;
    s.vy += -s.y * 0.0045 * alpha;
    s.vx *= 0.62;
    s.vy *= 0.62;
    if (s.fx !== null && s.fy !== null) {
      s.x = s.fx;
      s.y = s.fy;
      s.vx = 0;
      s.vy = 0;
    } else {
      s.x += s.vx;
      s.y += s.vy;
    }
  }
}

function simBounds(nodes: SimNode[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of nodes) {
    minX = Math.min(minX, s.x - s.r);
    minY = Math.min(minY, s.y - s.r);
    maxX = Math.max(maxX, s.x + s.r);
    maxY = Math.max(maxY, s.y + s.r);
  }
  return { minX, minY, maxX, maxY };
}

/** Settled positions (kept for compatibility / tests). */
export function layoutGraph(data: GraphData, w: number, h: number): Map<string, Pt> {
  const { nodes, edges } = buildSim(data, new Map());
  let alpha = 1;
  for (let i = 0; i < 320; i++) {
    tickSim(nodes, edges, alpha);
    alpha *= 0.982;
  }
  const b = simBounds(nodes);
  const out = new Map<string, Pt>();
  if (!b) return out;
  const bw = Math.max(1, b.maxX - b.minX);
  const bh = Math.max(1, b.maxY - b.minY);
  const k = Math.min((w - 40) / bw, (h - 40) / bh);
  for (const s of nodes) {
    out.set(s.id, {
      x: w / 2 + (s.x - (b.minX + b.maxX) / 2) * k,
      y: h / 2 + (s.y - (b.minY + b.maxY) / 2) * k,
    });
  }
  return out;
}

interface Cam {
  x: number; // screen = world * k + (x, y)
  y: number;
  k: number;
}

export function GraphCanvas({
  data,
  width,
  height,
  selected,
  onSelect,
  onDeselect,
  localOnly,
  mini,
}: {
  data: GraphData;
  width?: number;
  height?: number;
  selected: string | null;
  onSelect: (node: GraphNode) => void;
  onDeselect?: () => void;
  localOnly: boolean;
  mini?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const simRef = useRef<{ nodes: SimNode[]; edges: SimEdge[]; byId: Map<string, SimNode> }>({
    nodes: [],
    edges: [],
    byId: new Map(),
  });
  const alphaRef = useRef(0);
  const camRef = useRef<Cam>({ x: 0, y: 0, k: 1 });
  const camTargetRef = useRef<Cam>({ x: 0, y: 0, k: 1 });
  const sizeRef = useRef<{ w: number; h: number }>({ w: width ?? 800, h: height ?? 600 });
  const hoverRef = useRef<string | null>(null);
  const dragRef = useRef<{
    mode: "pan" | "node";
    nodeId?: string;
    startX: number;
    startY: number;
    camStart: Cam;
    moved: boolean;
    lastX: number;
    lastY: number;
    vx: number;
    vy: number;
  } | null>(null);
  const inertiaRef = useRef<{ vx: number; vy: number } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [zoomPct, setZoomPct] = useState(100);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const visible = useMemo(() => {
    let base = data;
    if (localOnly && selected) {
      const keep = new Set<string>([selected]);
      for (const e of data.edges) {
        if (e.src === selected) keep.add(e.dst);
        if (e.dst === selected) keep.add(e.src);
      }
      base = {
        nodes: data.nodes.filter((n) => keep.has(n.id)),
        edges: data.edges.filter((e) => keep.has(e.src) && keep.has(e.dst)),
      };
    }
    if (base.nodes.length <= MAX_NODES) return base;
    const degree = new Map<string, number>();
    for (const e of base.edges) {
      degree.set(e.src, (degree.get(e.src) || 0) + 1);
      degree.set(e.dst, (degree.get(e.dst) || 0) + 1);
    }
    const nodes = [...base.nodes]
      .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0))
      .slice(0, MAX_NODES);
    const ids = new Set(nodes.map((n) => n.id));
    return { nodes, edges: base.edges.filter((e) => ids.has(e.src) && ids.has(e.dst)) };
  }, [data, localOnly, selected]);

  const neighbors = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const e of visible.edges) {
      if (!map.has(e.src)) map.set(e.src, new Set());
      if (!map.has(e.dst)) map.set(e.dst, new Set());
      map.get(e.src)!.add(e.dst);
      map.get(e.dst)!.add(e.src);
    }
    return map;
  }, [visible]);

  const scheduleDrawRef = useRef<() => void>(() => {});

  const fit = useCallback((animate = true) => {
    const { nodes } = simRef.current;
    const b = simBounds(nodes);
    const { w, h } = sizeRef.current;
    if (!b || w === 0 || h === 0) return;
    const pad = mini ? 18 : 40;
    const bw = Math.max(1, b.maxX - b.minX);
    const bh = Math.max(1, b.maxY - b.minY);
    const k = Math.max(0.05, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh, mini ? 1.2 : 2.2));
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    const target: Cam = { k, x: w / 2 - cx * k, y: h / 2 - cy * k };
    camTargetRef.current = target;
    if (!animate) camRef.current = { ...target };
    scheduleDrawRef.current();
  }, [mini]);

  // (Re)build the sim when the visible graph changes; pre-settle a
  // chunk synchronously so the first paint already fills the view,
  // then fit and let the animation finish the job.
  useEffect(() => {
    const sim = buildSim(visible, simRef.current.byId);
    simRef.current = sim;
    let alpha = 1;
    for (let i = 0; i < 170; i++) {
      tickSim(sim.nodes, sim.edges, alpha);
      alpha *= 0.982;
    }
    alphaRef.current = alpha;
    fit(false);
  }, [visible, fit]);

  // Canvas sizing (container-driven, DPR-aware).
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (w === 0 || h === 0) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const first = sizeRef.current.w === (width ?? 800) && simRef.current.nodes.length > 0;
      sizeRef.current = { w, h };
      if (first) fit(false);
      scheduleDrawRef.current();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [fit, width]);

  // Render loop: schedules frames while simulation is warm, camera eases,
  // or user drags/glides, then stops completely when settled.
  useEffect(() => {
    let raf = 0;
    let disposed = false;
    let lastZoomShown = -1;
    const draw = () => {
      raf = 0;
      if (disposed) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const { w, h } = sizeRef.current;
      if (w === 0 || h === 0) return;
      const sim = simRef.current;
      if (alphaRef.current > 0.004) {
        tickSim(sim.nodes, sim.edges, alphaRef.current);
        alphaRef.current *= 0.982;
      } else {
        alphaRef.current = 0;
      }
      if (inertiaRef.current && !dragRef.current) {
        camTargetRef.current.x += inertiaRef.current.vx;
        camTargetRef.current.y += inertiaRef.current.vy;
        inertiaRef.current.vx *= 0.92;
        inertiaRef.current.vy *= 0.92;
        if (Math.hypot(inertiaRef.current.vx, inertiaRef.current.vy) < 0.05) inertiaRef.current = null;
      }
      const cam = camRef.current;
      const tgt = camTargetRef.current;
      const dx = tgt.x - cam.x;
      const dy = tgt.y - cam.y;
      const dk = tgt.k - cam.k;
      const camMoving = Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05 || Math.abs(dk) > 0.0005;
      if (camMoving) {
        cam.x += dx * 0.22;
        cam.y += dy * 0.22;
        cam.k += dk * 0.22;
      } else {
        cam.x = tgt.x;
        cam.y = tgt.y;
        cam.k = tgt.k;
      }
      const zp = Math.round(cam.k * 100);
      if (zp !== lastZoomShown) {
        lastZoomShown = zp;
        setZoomPct(zp);
      }

      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = BG;
      ctx.fillRect(0, 0, w, h);

      const focusId = hoverRef.current ?? selectedRef.current;
      const focusSet = focusId ? neighbors.get(focusId) : undefined;
      const isLit = (id: string) => !focusId || id === focusId || (focusSet?.has(id) ?? false);

      const sx = (x: number) => x * cam.k + cam.x;
      const sy = (y: number) => y * cam.k + cam.y;

      // Edges.
      ctx.lineWidth = 1;
      for (const e of sim.edges) {
        const lit = isLit(e.a.id) && isLit(e.b.id);
        const active = focusId !== null && (e.a.id === focusId || e.b.id === focusId);
        ctx.strokeStyle = active
          ? e.kind === "mentions"
            ? "rgba(228,90,58,.75)"
            : "rgba(190,196,214,.8)"
          : lit
            ? e.kind === "mentions"
              ? "rgba(228,90,58,.3)"
              : "rgba(255,255,255,.16)"
            : "rgba(255,255,255,.045)";
        ctx.setLineDash(e.kind === "links" ? [3, 3] : []);
        ctx.beginPath();
        ctx.moveTo(sx(e.a.x), sy(e.a.y));
        ctx.lineTo(sx(e.b.x), sy(e.b.y));
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Nodes.
      for (const s of sim.nodes) {
        const x = sx(s.x);
        const y = sy(s.y);
        const r = Math.max(1.6, s.r * cam.k);
        if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue;
        ctx.globalAlpha = isLit(s.id) ? 1 : 0.22;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = COLORS[s.node.kind];
        ctx.fill();
        if (s.id === selectedRef.current || s.id === hoverRef.current) {
          ctx.lineWidth = 1.8;
          ctx.strokeStyle = "#fff";
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      // Labels: zoom/degree-gated, overlap-filtered, centred under
      // the node with a halo so they stay readable over edges.
      const minDegree = cam.k < 0.45 ? 7 : cam.k < 0.75 ? 4 : cam.k < 1.15 ? 2 : cam.k < 1.8 ? 1 : 0;
      const fontPx = mini ? 9.5 : 11;
      ctx.font = `${fontPx}px Inter, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const placed: { x: number; y: number; w: number; h: number }[] = [];
      const candidates = [...sim.nodes].sort((a, b) => b.degree - a.degree);
      for (const s of candidates) {
        const forced = s.id === hoverRef.current || s.id === selectedRef.current || (focusSet?.has(s.id) ?? false);
        if (!forced && s.degree < minDegree) continue;
        if (focusId && !isLit(s.id) && !forced) continue;
        const x = sx(s.x);
        const y = sy(s.y) + Math.max(1.6, s.r * cam.k) + 3;
        if (x < -60 || y < -20 || x > w + 60 || y > h + 20) continue;
        const label = s.node.label.length > 24 ? s.node.label.slice(0, 23) + "…" : s.node.label;
        const tw = ctx.measureText(label).width;
        const rect = { x: x - tw / 2, y, w: tw, h: fontPx + 2 };
        const overlaps = placed.some(
          (p) => rect.x < p.x + p.w + 3 && rect.x + rect.w + 3 > p.x && rect.y < p.y + p.h + 2 && rect.y + rect.h + 2 > p.y,
        );
        if (overlaps && !forced) continue;
        placed.push(rect);
        ctx.lineWidth = 3;
        ctx.strokeStyle = BG;
        ctx.strokeText(label, x, y);
        ctx.fillStyle = s.id === hoverRef.current ? "#f4f4f7" : "#a7abb8";
        ctx.fillText(label, x, y);
      }
      if (alphaRef.current > 0 || inertiaRef.current !== null || dragRef.current !== null || camMoving) {
        schedule();
      }
    };
    const schedule = () => {
      if (!disposed && !raf) raf = requestAnimationFrame(draw);
    };
    scheduleDrawRef.current = schedule;
    schedule();
    return () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      scheduleDrawRef.current = () => {};
    };
  }, [neighbors, mini, selected]);

  const toScreen = (e: React.PointerEvent | React.WheelEvent): Pt => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const nodeAt = (screen: Pt): SimNode | null => {
    const cam = camRef.current;
    let best: SimNode | null = null;
    let bestD = Infinity;
    for (const s of simRef.current.nodes) {
      const dx = s.x * cam.k + cam.x - screen.x;
      const dy = s.y * cam.k + cam.y - screen.y;
      const d = Math.hypot(dx, dy);
      const limit = Math.max(7, s.r * cam.k + 4);
      if (d <= limit && d < bestD) {
        best = s;
        bestD = d;
      }
    }
    return best;
  };

  const zoomAt = useCallback((screen: Pt, factor: number) => {
    const tgt = camTargetRef.current;
    const k = Math.max(0.05, Math.min(6, tgt.k * factor));
    const wx = (screen.x - tgt.x) / tgt.k;
    const wy = (screen.y - tgt.y) / tgt.k;
    camTargetRef.current = { k, x: screen.x - wx * k, y: screen.y - wy * k };
    scheduleDrawRef.current();
  }, []);

  const onWheel = (e: React.WheelEvent) => {
    if (mini) return;
    const step = e.ctrlKey ? 1.04 : 1.13;
    zoomAt(toScreen(e), e.deltaY < 0 ? step : 1 / step);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (mini) return;
    (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    inertiaRef.current = null;
    const screen = toScreen(e);
    const hit = nodeAt(screen);
    if (hit && e.button === 0) {
      dragRef.current = {
        mode: "node",
        nodeId: hit.id,
        startX: screen.x,
        startY: screen.y,
        camStart: { ...camTargetRef.current },
        moved: false,
        lastX: screen.x,
        lastY: screen.y,
        vx: 0,
        vy: 0,
      };
    } else {
      dragRef.current = {
        mode: "pan",
        startX: screen.x,
        startY: screen.y,
        camStart: { ...camTargetRef.current },
        moved: false,
        lastX: screen.x,
        lastY: screen.y,
        vx: 0,
        vy: 0,
      };
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const screen = toScreen(e);
    const drag = dragRef.current;
    if (!drag) {
      const hit = nodeAt(screen);
      const id = hit?.id ?? null;
      if (id !== hoverRef.current) {
        hoverRef.current = id;
        setHover(id);
        scheduleDrawRef.current();
      }
      if (canvasRef.current) canvasRef.current.style.cursor = hit ? "pointer" : mini ? "default" : "grab";
      return;
    }
    const dx = screen.x - drag.startX;
    const dy = screen.y - drag.startY;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    drag.vx = screen.x - drag.lastX;
    drag.vy = screen.y - drag.lastY;
    drag.lastX = screen.x;
    drag.lastY = screen.y;
    if (drag.mode === "pan") {
      const next: Cam = { ...drag.camStart, x: drag.camStart.x + dx, y: drag.camStart.y + dy };
      camTargetRef.current = next;
      camRef.current = { ...next };
    } else if (drag.nodeId) {
      const s = simRef.current.byId.get(drag.nodeId);
      if (s) {
        const cam = camRef.current;
        s.fx = (screen.x - cam.x) / cam.k;
        s.fy = (screen.y - cam.y) / cam.k;
        s.x = s.fx;
        s.y = s.fy;
        alphaRef.current = Math.max(alphaRef.current, 0.25);
      }
    }
    scheduleDrawRef.current();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    if (drag.mode === "node" && drag.nodeId) {
      const s = simRef.current.byId.get(drag.nodeId);
      if (s) {
        s.fx = null;
        s.fy = null;
      }
      if (!drag.moved && s) onSelect(s.node);
    } else if (drag.mode === "pan") {
      if (!drag.moved) {
        onDeselect?.();
      } else if (Math.hypot(drag.vx, drag.vy) > 1.5) {
        inertiaRef.current = { vx: drag.vx, vy: drag.vy };
      }
    }
    scheduleDrawRef.current();
    void e;
  };

  const onClickMini = (e: React.MouseEvent) => {
    if (!mini) return;
    const rect = canvasRef.current!.getBoundingClientRect();
    const hit = nodeAt({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    if (hit) onSelect(hit.node);
  };

  return (
    <div
      ref={wrapRef}
      className="relative"
      style={
        mini
          ? { width: width ?? "100%", height: height ?? 196 }
          : { position: "absolute", inset: 0 }
      }
    >
      <canvas
        ref={canvasRef}
        className="block h-full w-full touch-none"
        style={{ cursor: mini ? "default" : "grab" }}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => {
          hoverRef.current = null;
          setHover(null);
        }}
        onDoubleClick={() => !mini && fit()}
        onClick={onClickMini}
      />
      {!mini && (
        <div className="absolute right-3 top-3 flex items-center gap-1 rounded-[8px] border border-line bg-panel2/90 p-1 text-[11px] text-muted">
          <button
            title="Zoom out"
            className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] hover:bg-panel3 hover:text-ink"
            onClick={() => zoomAt({ x: sizeRef.current.w / 2, y: sizeRef.current.h / 2 }, 1 / 1.25)}
          >
            −
          </button>
          <span className="w-[42px] text-center font-mono">{zoomPct}%</span>
          <button
            title="Zoom in"
            className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] hover:bg-panel3 hover:text-ink"
            onClick={() => zoomAt({ x: sizeRef.current.w / 2, y: sizeRef.current.h / 2 }, 1.25)}
          >
            +
          </button>
          <button
            title="Fit graph to view (double-click canvas)"
            className="rounded-[6px] px-2 py-1 hover:bg-panel3 hover:text-ink"
            onClick={() => fit()}
          >
            Fit
          </button>
        </div>
      )}
      {hover && !mini && (
        <div className="pointer-events-none absolute bottom-3 right-3 max-w-[360px] truncate rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1.5 text-[11.5px] text-ink">
          {simRef.current.byId.get(hover)?.node.label}
          <span className="ml-2 text-faint">
            {neighbors.get(hover)?.size ?? 0} links
          </span>
        </div>
      )}
    </div>
  );
}

export function GraphView({
  data,
  loading,
  onRefresh,
  onOpenNode,
}: {
  data: GraphData | null;
  loading: boolean;
  onRefresh: () => void;
  onOpenNode: (node: GraphNode) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [localOnly, setLocalOnly] = useState(false);
  const [kinds, setKinds] = useState<Record<Kind, boolean>>({ file: true, note: true, thread: true, drawing: true, project: true });

  const filtered = useMemo(() => {
    if (!data) return null;
    const nodes = data.nodes.filter((n) => kinds[n.kind]);
    const ids = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      edges: data.edges.filter((e) => ids.has(e.src) && ids.has(e.dst)),
    };
  }, [data, kinds]);

  const selectedNode = data?.nodes.find((n) => n.id === selected) || null;

  return (
    <section className="flex min-w-0 flex-1 flex-col bg-bg">
      <div className="flex h-[42px] items-center gap-2 border-b border-line bg-panel px-4">
        <h1 className="text-[13.5px] font-semibold">Project graph</h1>
        <span className="hidden text-[11.5px] text-faint lg:inline">
          {data
            ? `${filtered?.nodes.length ?? 0} of ${data.nodes.length} nodes · ${filtered?.edges.length ?? 0} edges`
            : "imports, note links & thread mentions"}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {(Object.keys(kinds) as Kind[]).map((k) => (
            <button
              key={k}
              onClick={() => setKinds((v) => ({ ...v, [k]: !v[k] }))}
              className={`flex items-center gap-1.5 rounded-[7px] border px-2 py-1.5 text-[11.5px] ${kinds[k] ? "border-line2 text-ink" : "border-line text-faint opacity-60"}`}
            >
              <span className="h-2 w-2 rounded-full" style={{ background: COLORS[k] }} />
              {k}s
            </button>
          ))}
          <button
            onClick={() => setLocalOnly((v) => !v)}
            disabled={!selected}
            className={`rounded-[7px] border px-2 py-1.5 text-[11.5px] ${localOnly ? "border-amber/40 text-amber2" : "border-line bg-panel2 text-muted"} disabled:opacity-40`}
          >
            Local graph
          </button>
          <button
            onClick={onRefresh}
            className="flex items-center gap-1 rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[11.5px] text-muted"
          >
            <Icon d={ICONS.refresh} size={12} /> Rebuild
          </button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden bg-[#08080d]">
        {filtered && filtered.nodes.length > 0 ? (
          <GraphCanvas
            data={filtered}
            selected={selected}
            localOnly={localOnly}
            onSelect={(n) => {
              setSelected(n.id);
              onOpenNode(n);
            }}
            onDeselect={() => setSelected(null)}
          />
        ) : (
          <div className="grid h-full place-items-center px-6">
            <div className="max-w-[420px] text-center">
              {filtered ? (
                <>
                  <div className="mb-1.5 text-[13px] font-semibold text-ink">
                    {filtered.nodes.length === 0 && data && data.nodes.length > 0
                      ? "Every node kind is hidden"
                      : "No graph nodes yet"}
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-faint">
                    {filtered.nodes.length === 0 && data && data.nodes.length > 0
                      ? "Turn a kind back on in the toolbar above to see its nodes."
                      : data
                        ? "CodeVeen draws this from real imports, note links and thread mentions. Indexed files with no imports and no links are not nodes, so a flat project can legitimately draw nothing."
                        : api.isTauri
                          ? "No folder is open. Open one and the graph builds from its imports and note links."
                          : "Open the desktop app to build the graph from a real workspace."}
                  </p>
                  {data && (
                    <button
                      onClick={onRefresh}
                      className="mt-3 rounded-[7px] border border-line2 bg-panel2 px-2.5 py-1.5 text-[11.5px] text-muted hover:text-ink"
                    >
                      Rebuild graph
                    </button>
                  )}
                </>
              ) : (
                <div className="text-[13px] text-faint">
                  {loading ? "Building graph from your files…" : api.isTauri ? "Open a folder to build the graph." : "Open the desktop app to build the graph."}
                </div>
              )}
            </div>
          </div>
        )}
        {selectedNode && (
          <div className="absolute bottom-3 left-3 rounded-[9px] border border-line2 bg-panel2 px-3 py-2 text-[12px]">
            <b>{selectedNode.label}</b>
            <span className="ml-2 text-faint">{selectedNode.kind}</span>
            <button
              title="Clear selection"
              onClick={() => setSelected(null)}
              className="ml-2 text-faint hover:text-ink"
            >
              <Icon d={ICONS.x} size={11} />
            </button>
            <div className="mt-0.5 max-w-[420px] truncate font-mono text-[11px] text-muted">
              {selectedNode.path || selectedNode.thread_id}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
