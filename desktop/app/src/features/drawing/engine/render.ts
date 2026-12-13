// Renderer — one draw function, LLD section 2.
// Clears the canvas, fills the dark infinite-canvas background, applies
// the camera, draws frames and nodes in order, guides, the area-select
// marquee, the path preview, and the selection outline + handles last.
// Canvas v1: line/arrow/path/star/polygon, gradient fills, shadows,
// dashed strokes, wrapping text, frame clipping (already in the spike).

import type {
  Bounds,
  Camera,
  DesignFile,
  DesignNode,
  Frame,
  Point,
} from "./types";
import { getHandles, selectionBounds, absoluteNodes } from "./selection";
import { screenToCanvas } from "./camera";
import { wrapLines } from "./text";
import type { Guide } from "./snap";

export interface Viewport {
  width: number;
  height: number;
}

export interface RenderExtras {
  /** Pink snap guides, in page canvas units. */
  guides?: Guide[];
  /** Area-select marquee box, in page canvas units. */
  marquee?: Bounds | null;
  /** Node being drag-created (drawn semi-transparent in its frame). */
  draft?: { frameId: string; node: DesignNode } | null;
  /** Laser-pointer trail (page canvas units), alpha 0..1 per point. */
  laser?: { x: number; y: number; alpha: number }[] | null;
  /** Points placed so far with the path tool, in page canvas units. */
  pathPoints?: Point[] | null;
  /** Current mouse point while placing a path, in page canvas units. */
  pathCursor?: Point | null;
  /** Draw the dot grid (default true). */
  showGrid?: boolean;
  /** Mouse position WHILE it is moving, in screen pixels relative to the
   *  canvas element. Dots near it turn solid white; when the pointer
   *  stops it becomes null and the dots go back to gray. */
  hover?: Point | null;
  /** Only this page's frames are drawn (multi-page). Default: all pages. */
  pageId?: string;
  /** Loaded image elements by source URL, for image nodes. */
  images?: Map<string, HTMLImageElement>;
  /** Selected frame's bounds (page canvas units), for the frame outline. */
  frameSelection?: Bounds | null;
}

/** The infinite canvas outside the frames is dark, like Figma. */
export const CANVAS_BG = "#0F1115";

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

function starPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  points: number
): void {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const outer = Math.min(w, h) / 2;
  const inner = outer * 0.45;
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (Math.PI * i) / points - Math.PI / 2;
    const px = cx + Math.cos(a) * r;
    const py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function polygonPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  sides: number
): void {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rx = w / 2;
  const ry = h / 2;
  ctx.beginPath();
  for (let i = 0; i < sides; i++) {
    const a = (Math.PI * 2 * i) / sides - Math.PI / 2;
    const px = cx + Math.cos(a) * rx;
    const py = cy + Math.sin(a) * ry;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

/** Heart, drawn with bezier curves in the node's box (0..1 proportions). */
function heartPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  const px = (fx: number) => x + fx * w;
  const py = (fy: number) => y + fy * h;
  ctx.beginPath();
  ctx.moveTo(px(0.5), py(0.92));
  ctx.bezierCurveTo(px(0.08), py(0.62), px(0.04), py(0.28), px(0.24), py(0.14));
  ctx.bezierCurveTo(px(0.38), py(0.05), px(0.5), py(0.2), px(0.5), py(0.3));
  ctx.bezierCurveTo(px(0.5), py(0.2), px(0.62), py(0.05), px(0.76), py(0.14));
  ctx.bezierCurveTo(px(0.96), py(0.28), px(0.92), py(0.62), px(0.5), py(0.92));
  ctx.closePath();
}

/** Triangle: apex top-centre, base along the bottom of the box. */
function trianglePath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  ctx.beginPath();
  ctx.moveTo(x + w / 2, y);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
}

/** Diamond: points at the middle of each edge of the box. */
function diamondPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  ctx.beginPath();
  ctx.moveTo(x + w / 2, y);
  ctx.lineTo(x + w, y + h / 2);
  ctx.lineTo(x + w / 2, y + h);
  ctx.lineTo(x, y + h / 2);
  ctx.closePath();
}

/**
 * One arrowhead. `tip` is the point the head points at, `angle` the
 * direction of travel (radians), `len` the head length. The head is sized
 * from the stroke width by the caller, so a thick arrow gets a head to
 * match — the old fixed 12px head looked lost on thick lines and crude
 * on thin ones — and clamped so a short arrow never gets a head bigger
 * than the line itself.
 */
function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  tip: Point,
  angle: number,
  len: number,
  lineWidth: number,
  style: "triangle" | "open" | "diamond" | "dot",
  color: string
): void {
  const half = len * 0.45;
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  // Perpendicular unit vector.
  const vx = -uy;
  const vy = ux;
  if (style === "dot") {
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, Math.max(3, len * 0.35), 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    return;
  }
  if (style === "open") {
    ctx.beginPath();
    ctx.moveTo(tip.x - len * ux + half * vx, tip.y - len * uy + half * vy);
    ctx.lineTo(tip.x, tip.y);
    ctx.lineTo(tip.x - len * ux - half * vx, tip.y - len * uy - half * vy);
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.5, lineWidth);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - len * ux + half * vx, tip.y - len * uy + half * vy);
  if (style === "diamond") {
    ctx.lineTo(tip.x - len * 2 * ux, tip.y - len * 2 * uy);
  }
  ctx.lineTo(tip.x - len * ux - half * vx, tip.y - len * uy - half * vy);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

/** Fill style for a node: solid colour or a linear gradient. */
function fillStyleFor(
  ctx: CanvasRenderingContext2D,
  node: DesignNode
): string | CanvasGradient {
  if (node.fillType === "gradient" && node.gradient) {
    const { from, to, angle } = node.gradient;
    const rad = (angle * Math.PI) / 180;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    const half =
      (Math.abs(node.width * dx) + Math.abs(node.height * dy)) / 2;
    const g = ctx.createLinearGradient(
      cx - dx * half,
      cy - dy * half,
      cx + dx * half,
      cy + dy * half
    );
    g.addColorStop(0, from);
    g.addColorStop(1, to);
    return g;
  }
  return node.fill;
}

function applyStroke(
  ctx: CanvasRenderingContext2D,
  node: DesignNode
): void {
  ctx.strokeStyle = node.stroke;
  ctx.lineWidth = node.strokeWidth;
  ctx.setLineDash(node.strokeDash ?? []);
}


/** Handwriting-style font stack — the Excalidraw look for board text. */
export const HAND_FONT =
  '"Segoe Print","Bradley Hand","Comic Sans MS","Chalkboard SE",cursive';

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Subdivide + jitter a polyline so strokes look hand-drawn (seeded by
 *  node id, so the wobble is stable frame to frame — no flicker). */
function roughPoints(
  pts: Point[],
  closed: boolean,
  amp: number,
  rand: () => number
): Point[] {
  if (pts.length < 2) return pts;
  const out: Point[] = [];
  const segs = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < segs; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.round(len / 36));
    const nx = len > 0 ? -(b.y - a.y) / len : 0;
    const ny = len > 0 ? (b.x - a.x) / len : 0;
    for (let j = 0; j < steps; j++) {
      const t = j / steps;
      const wob = (rand() * 2 - 1) * amp * (j === 0 ? 0.45 : 1);
      out.push({
        x: a.x + (b.x - a.x) * t + nx * wob,
        y: a.y + (b.y - a.y) * t + ny * wob,
      });
    }
  }
  if (!closed) out.push({ ...pts[pts.length - 1] });
  return out;
}

function tracePoints(
  ctx: CanvasRenderingContext2D,
  pts: Point[],
  closed: boolean
): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i].x + pts[i + 1].x) / 2;
    const my = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
  }
  const last = pts[pts.length - 1];
  if (closed) {
    const mx = (last.x + pts[0].x) / 2;
    const my = (last.y + pts[0].y) / 2;
    ctx.quadraticCurveTo(last.x, last.y, mx, my);
    ctx.closePath();
  } else {
    ctx.lineTo(last.x, last.y);
  }
}

/** Clean outline path for the four whiteboard shapes. */
function cleanShapePath(ctx: CanvasRenderingContext2D, node: DesignNode): void {
  const { x, y, width: w, height: h } = node;
  if (node.type === "rect") {
    roundRectPath(ctx, x, y, w, h, node.cornerRadius);
  } else if (node.type === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  } else if (node.type === "diamond") {
    diamondPath(ctx, x, y, w, h);
  } else {
    trianglePath(ctx, x, y, w, h);
  }
}

/** Outline as points (for rough strokes). */
function shapeOutlinePoints(node: DesignNode): Point[] {
  const { x, y, width: w, height: h } = node;
  if (node.type === "ellipse") {
    const pts: Point[] = [];
    const n = 40;
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n;
      pts.push({ x: x + w / 2 + Math.cos(a) * (w / 2), y: y + h / 2 + Math.sin(a) * (h / 2) });
    }
    return pts;
  }
  if (node.type === "diamond") {
    return [
      { x: x + w / 2, y },
      { x: x + w, y: y + h / 2 },
      { x: x + w / 2, y: y + h },
      { x, y: y + h / 2 },
    ];
  }
  if (node.type === "triangle") {
    return [
      { x: x + w / 2, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ];
  }
  // rect, honouring corner radius with arc points
  const r = Math.max(0, Math.min(node.cornerRadius, w / 2, h / 2));
  if (r === 0) {
    return [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ];
  }
  const pts: Point[] = [];
  const corners: [number, number, number][] = [
    [x + w - r, y + r, -Math.PI / 2],
    [x + w - r, y + h - r, 0],
    [x + r, y + h - r, Math.PI / 2],
    [x + r, y + r, Math.PI],
  ];
  for (const [cx, cy, start] of corners) {
    for (let i = 0; i <= 3; i++) {
      const a = start + (Math.PI / 2) * (i / 3);
      pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    }
  }
  return pts;
}

function fillShape(ctx: CanvasRenderingContext2D, node: DesignNode): void {
  if (!node.fill) return;
  const style = node.fillStyle ?? "solid";
  if (style === "solid") {
    cleanShapePath(ctx, node);
    ctx.fillStyle = fillStyleFor(ctx, node);
    ctx.fill();
    return;
  }
  // Hachure / cross-hatch: a light tint plus hand-ruled diagonal lines.
  cleanShapePath(ctx, node);
  ctx.save();
  ctx.globalAlpha = node.opacity * 0.14;
  ctx.fillStyle = node.fill;
  ctx.fill();
  ctx.restore();
  ctx.save();
  cleanShapePath(ctx, node);
  ctx.clip();
  ctx.strokeStyle = node.fill;
  ctx.globalAlpha = node.opacity * 0.55;
  ctx.lineWidth = 1.3;
  const { x, y, width: w, height: h } = node;
  const gap = 9;
  ctx.beginPath();
  for (let d = -h; d < w + h; d += gap) {
    ctx.moveTo(x + d, y + h);
    ctx.lineTo(x + d + h, y);
    if (style === "cross") {
      ctx.moveTo(x + d, y);
      ctx.lineTo(x + d + h, y + h);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function strokeShape(ctx: CanvasRenderingContext2D, node: DesignNode): void {
  if (!node.stroke || node.strokeWidth <= 0) return;
  applyStroke(ctx, node);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (node.rough === false) {
    cleanShapePath(ctx, node);
    ctx.stroke();
    return;
  }
  const rand = seededRand(hashId(node.id));
  const pts = roughPoints(shapeOutlinePoints(node), true, 1.25, rand);
  tracePoints(ctx, pts, true);
  ctx.stroke();
  // Second faint pass, slightly offset — the sketch double-line.
  ctx.save();
  ctx.globalAlpha = node.opacity * 0.3;
  ctx.translate(0.8, 0.8);
  tracePoints(ctx, pts, true);
  ctx.stroke();
  ctx.restore();
}

function isLightHex(hex: string): boolean {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62;
}

/** Text inside a shape — centred, wrapped, clipped to the shape. */
function drawShapeLabel(ctx: CanvasRenderingContext2D, node: DesignNode): void {
  const text = (node.text ?? "").trim();
  if (!text) return;
  const fontSize = node.fontSize ?? 20;
  const factor =
    node.type === "rect" ? 0.88 : node.type === "ellipse" ? 0.68 : node.type === "diamond" ? 0.52 : 0.46;
  const innerW = Math.max(24, node.width * factor - 6);
  ctx.save();
  ctx.font = `600 ${fontSize}px ${node.fontFamily ?? HAND_FONT}`;
  const lines = wrapLines(text, innerW, (s) => ctx.measureText(s).width);
  const lineH = fontSize * (node.lineHeight ?? 1.25);
  const totalH = lines.length * lineH;
  const cx = node.x + node.width / 2;
  let startY = node.y + node.height / 2 - totalH / 2;
  if (node.type === "triangle") startY += node.height * 0.14;
  cleanShapePath(ctx, node);
  ctx.clip();
  ctx.fillStyle = node.labelColor || (isLightHex(node.fill) ? "#1A1205" : "#F4F4F7");
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  lines.forEach((line, i) => {
    ctx.fillText(line, cx, startY + i * lineH);
  });
  ctx.restore();
}

/** Centre-mirror for flipX/flipY (bbox-shaped nodes). Caller wraps
 *  the shape drawing in save/restore and draws any label outside. */
function applyFlip(ctx: CanvasRenderingContext2D, node: DesignNode): void {
  if ((!node.flipX && !node.flipY) || node.type === "text") return;
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  ctx.translate(cx, cy);
  ctx.scale(node.flipX ? -1 : 1, node.flipY ? -1 : 1);
  ctx.translate(-cx, -cy);
}

function drawNode(
  ctx: CanvasRenderingContext2D,
  node: DesignNode,
  images?: Map<string, HTMLImageElement>
): void {
  ctx.save();
  ctx.globalAlpha = node.opacity;
  if (node.shadow) {
    ctx.shadowColor = node.shadow.color;
    ctx.shadowBlur = node.shadow.blur;
    ctx.shadowOffsetX = node.shadow.offsetX;
    ctx.shadowOffsetY = node.shadow.offsetY;
  }
  if (node.rotation) {
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    ctx.translate(cx, cy);
    ctx.rotate((node.rotation * Math.PI) / 180);
    ctx.translate(-cx, -cy);
  }

  if (
    node.type === "rect" ||
    node.type === "ellipse" ||
    node.type === "diamond" ||
    node.type === "triangle"
  ) {
    ctx.save();
    applyFlip(ctx, node);
    fillShape(ctx, node);
    strokeShape(ctx, node);
    ctx.restore();
    drawShapeLabel(ctx, node);
  } else if (node.type === "star") {
    ctx.save();
    applyFlip(ctx, node);
    starPath(ctx, node.x, node.y, node.width, node.height, node.sides ?? 5);
    if (node.fill) {
      ctx.fillStyle = fillStyleFor(ctx, node);
      ctx.fill();
    }
    if (node.stroke && node.strokeWidth > 0) {
      applyStroke(ctx, node);
      ctx.stroke();
    }
    ctx.restore();
  } else if (node.type === "polygon") {
    ctx.save();
    applyFlip(ctx, node);
    polygonPath(ctx, node.x, node.y, node.width, node.height, node.sides ?? 6);
    if (node.fill) {
      ctx.fillStyle = fillStyleFor(ctx, node);
      ctx.fill();
    }
    if (node.stroke && node.strokeWidth > 0) {
      applyStroke(ctx, node);
      ctx.stroke();
    }
    ctx.restore();
  } else if (node.type === "heart") {
    ctx.save();
    applyFlip(ctx, node);
    heartPath(ctx, node.x, node.y, node.width, node.height);
    if (node.fill) {
      ctx.fillStyle = fillStyleFor(ctx, node);
      ctx.fill();
    }
    if (node.stroke && node.strokeWidth > 0) {
      applyStroke(ctx, node);
      ctx.stroke();
    }
    ctx.restore();
  } else if (node.type === "text") {
    const fontSize = node.fontSize ?? 16;
    const weight = node.fontWeight ?? 400;
    const style = node.fontStyle ?? "normal";
    const align = node.textAlign ?? "left";
    const font = `${style} ${weight} ${fontSize}px ${node.fontFamily ?? HAND_FONT}`;
    ctx.font = font;
    ctx.textBaseline = "top";
    ctx.textAlign = align;
    ctx.fillStyle = node.fill || "#F4F4F7";
    const lineHeight = node.lineHeight ?? 1.25;
    const lines = wrapLines(node.text ?? "", node.width, (s) =>
      ctx.measureText(s).width
    );
    const tx =
      align === "center"
        ? node.x + node.width / 2
        : align === "right"
          ? node.x + node.width
          : node.x;
    lines.forEach((line, i) => {
      ctx.fillText(line, tx, node.y + i * fontSize * lineHeight);
    });
    ctx.textAlign = "left";
  } else if (node.type === "line" || node.type === "arrow") {
    const pts = node.points ?? [
      { x: 0, y: 0 },
      { x: node.width, y: node.height },
    ];
    if (pts.length >= 2) {
      const sw = node.strokeWidth || 2;
      const color = node.stroke || node.fill || "#E8E8EC";
      const abs = pts.map((p) => ({ x: node.x + p.x, y: node.y + p.y }));
      const a = abs[0];
      const b = abs[abs.length - 1];
      ctx.strokeStyle = color;
      ctx.lineWidth = sw;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.setLineDash(node.strokeDash ?? []);
      if (node.arrowKind === "curved" && abs.length >= 3) {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(abs[1].x, abs[1].y, b.x, b.y);
        ctx.stroke();
      } else if (node.rough === false) {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        for (const p of abs.slice(1)) ctx.lineTo(p.x, p.y);
        ctx.stroke();
      } else {
        const rand = seededRand(hashId(node.id));
        const pts = roughPoints(abs, false, 1.1, rand);
        tracePoints(ctx, pts, false);
        ctx.stroke();
        ctx.save();
        ctx.globalAlpha = node.opacity * 0.3;
        ctx.translate(0.7, 0.7);
        tracePoints(ctx, pts, false);
        ctx.stroke();
        ctx.restore();
      }
      // Arrowheads: sized from the stroke width, clamped so a short
      // arrow never gets a head bigger than the line itself.
      const lineLen = Math.hypot(b.x - a.x, b.y - a.y);
      const headLen = Math.max(4, Math.min(Math.max(10, sw * 4), lineLen * 0.45));
      const headAt = (
        tip: Point,
        from: Point,
        style: "triangle" | "open" | "diamond" | "dot"
      ) => {
        const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
        drawArrowHead(ctx, tip, angle, headLen, sw, style, color);
      };
      const endStyle =
        node.type === "arrow" ? (node.headEnd ?? "triangle") : (node.headEnd ?? "none");
      const startStyle = node.headStart ?? "none";
      if (node.type === "arrow" || endStyle !== "none" || startStyle !== "none") {
        if (endStyle !== "none") {
          const from =
            node.arrowKind === "curved" && abs.length >= 3
              ? abs[abs.length - 2]
              : abs[abs.length - 2] ?? a;
          headAt(b, from, endStyle);
        }
        if (startStyle !== "none") {
          const from =
            node.arrowKind === "curved" && abs.length >= 3
              ? abs[1]
              : abs[1] ?? b;
          headAt(a, from, startStyle);
        }
      }
    }
  } else if (node.type === "image") {
    ctx.save();
    applyFlip(ctx, node);
    const img = node.src ? images?.get(node.src) : undefined;
    if (img && img.complete && img.naturalWidth > 0) {
      ctx.drawImage(img, node.x, node.y, node.width, node.height);
    } else {
      // No picture loaded yet (or none attached): dashed placeholder box.
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = "#94A3B8";
      ctx.lineWidth = 1;
      ctx.strokeRect(node.x, node.y, node.width, node.height);
      ctx.setLineDash([]);
      ctx.fillStyle = "#94A3B8";
      ctx.font = `12px Inter, system-ui, sans-serif`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.fillText("Image", node.x + node.width / 2, node.y + node.height / 2);
      ctx.textAlign = "left";
    }
    ctx.restore();
  } else if (node.type === "path") {
    const pts = node.points ?? [];
    if (pts.length >= 2 && !node.closed && pts.some((p) => p.w !== undefined)) {
      // Freehand pen: stroke segment by segment so width can follow
      // the pointer-speed widths stored on the points.
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = node.stroke || node.fill || "#E8E8EC";
      ctx.setLineDash(node.strokeDash ?? []);
      const base = node.strokeWidth || 2;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        ctx.beginPath();
        ctx.moveTo(node.x + a.x, node.y + a.y);
        ctx.lineTo(node.x + b.x, node.y + b.y);
        ctx.lineWidth = base * (((a.w ?? 1) + (b.w ?? 1)) / 2);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    } else if (pts.length >= 2) {
      ctx.beginPath();
      ctx.moveTo(node.x + pts[0].x, node.y + pts[0].y);
      // Smooth curve through the points (quadratic midpoints).
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = (pts[i].x + pts[i + 1].x) / 2;
        const my = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(
          node.x + pts[i].x,
          node.y + pts[i].y,
          node.x + mx,
          node.y + my
        );
      }
      ctx.lineTo(
        node.x + pts[pts.length - 1].x,
        node.y + pts[pts.length - 1].y
      );
      if (node.closed) ctx.closePath();
      if (node.closed && node.fill) {
        ctx.fillStyle = fillStyleFor(ctx, node);
        ctx.fill();
      }
      if (node.stroke && node.strokeWidth > 0) {
        applyStroke(ctx, node);
        ctx.stroke();
      } else if (!node.closed) {
        // Open paths draw with the fill colour as the stroke when no
        // stroke is set, so a freehand path is visible by default.
        ctx.strokeStyle = node.fill || "#E8E8EC";
        ctx.lineWidth = node.strokeWidth || 2;
        ctx.setLineDash(node.strokeDash ?? []);
        ctx.stroke();
      }
    }
  } else {
    // image: not drawn in v1 — dashed placeholder box.
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "#94A3B8";
    ctx.lineWidth = 1;
    ctx.strokeRect(node.x, node.y, node.width, node.height);
    ctx.setLineDash([]);
  }
  if (node.link && node.type !== "line" && node.type !== "arrow" && node.type !== "path") {
    const label = `↗ ${node.link.label.length > 22 ? node.link.label.slice(0, 21) + "…" : node.link.label}`;
    ctx.font = "600 10px ui-monospace, SFMono-Regular, monospace";
    const tw = ctx.measureText(label).width + 12;
    const bx = node.x + node.width - tw - 6;
    const by = node.y - 10;
    ctx.fillStyle = "rgba(18, 20, 28, 0.94)";
    ctx.strokeStyle = "rgba(228, 90, 58, 0.65)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, 18, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#f07a5c";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, bx + 6, by + 9);
  }
  ctx.restore();
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  viewport: Viewport,
  hover?: Point | null
): void {
  // The step adapts to zoom: at low zoom a fixed 24-unit step would put
  // the dots ~2px apart on screen while each dot is 2.5px wide, so they
  // merge into a noisy wash (and the white hover dots into one blob).
  // Doubling the step keeps the on-screen spacing >= ~16px at any zoom.
  let step = 24;
  while (step * camera.zoom < 16) step *= 2;
  const topLeft = screenToCanvas({ x: 0, y: 0 }, camera);
  const bottomRight = screenToCanvas(
    { x: viewport.width, y: viewport.height },
    camera
  );
  // Dots are a little bigger now (2.5 canvas units). Dots near the moving
  // pointer turn a softer white and slightly bigger still; when the pointer
  // stops, hover is null and every dot is gray again.
  const size = 2.5 / camera.zoom;
  const hotSize = 3 / camera.zoom;
  // Hot radius in screen pixels, so the white patch stays the same size
  // on screen at any zoom instead of shrinking into a blob.
  const hotRadius = 70 / camera.zoom;
  const hot = hover ? screenToCanvas(hover, camera) : null;
  const startX = Math.floor(topLeft.x / step) * step;
  const startY = Math.floor(topLeft.y / step) * step;
  for (let x = startX; x <= bottomRight.x; x += step) {
    for (let y = startY; y <= bottomRight.y; y += step) {
      const isHot =
        hot !== null &&
        Math.abs(x - hot.x) <= hotRadius &&
        Math.abs(y - hot.y) <= hotRadius &&
        Math.hypot(x - hot.x, y - hot.y) <= hotRadius;
      ctx.fillStyle = isHot
        ? "rgba(255, 255, 255, 0.6)"
        : "rgba(255, 255, 255, 0.14)";
      const s = isHot ? hotSize : size;
      ctx.fillRect(x, y, s, s);
    }
  }
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  frame: Frame,
  _camera: Camera,
  draft: { frameId: string; node: DesignNode } | null,
  images?: Map<string, HTMLImageElement>
): void {
  // Whiteboard: every frame is the infinite canvas — no artboard box,
  // no clipping, no border, no frame label. Nodes live directly on
  // the dark dot-grid background, Excalidraw-style.
  ctx.save();
  ctx.translate(frame.x, frame.y);
  for (const node of frame.nodes) {
    if (!node.hidden) drawNode(ctx, node, images);
  }
  if (draft && draft.frameId === frame.id) {
    ctx.globalAlpha = 0.75;
    drawNode(ctx, draft.node, images);
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}

function drawGuides(
  ctx: CanvasRenderingContext2D,
  guides: Guide[],
  camera: Camera,
  viewport: Viewport
): void {
  const topLeft = screenToCanvas({ x: 0, y: 0 }, camera);
  const bottomRight = screenToCanvas(
    { x: viewport.width, y: viewport.height },
    camera
  );
  ctx.strokeStyle = "#EC4899";
  ctx.lineWidth = 1 / camera.zoom;
  for (const g of guides) {
    ctx.beginPath();
    if (g.orientation === "v") {
      ctx.moveTo(g.value, topLeft.y);
      ctx.lineTo(g.value, bottomRight.y);
    } else {
      ctx.moveTo(topLeft.x, g.value);
      ctx.lineTo(bottomRight.x, g.value);
    }
    ctx.stroke();
  }
}

function drawMarquee(
  ctx: CanvasRenderingContext2D,
  marquee: Bounds,
  camera: Camera
): void {
  ctx.save();
  ctx.strokeStyle = "#6965db";
  ctx.lineWidth = 1 / camera.zoom;
  ctx.setLineDash([4 / camera.zoom, 4 / camera.zoom]);
  ctx.fillStyle = "rgba(105, 101, 219, 0.10)";
  ctx.fillRect(marquee.x, marquee.y, marquee.width, marquee.height);
  ctx.strokeRect(marquee.x, marquee.y, marquee.width, marquee.height);
  ctx.restore();
}

/** Laser pointer: glowing ember trail that fades head→tail. */
function drawLaser(
  ctx: CanvasRenderingContext2D,
  points: { x: number; y: number; alpha: number }[],
  camera: Camera
): void {
  if (points.length === 0) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const alpha = Math.max(a.alpha, b.alpha);
    if (alpha <= 0.01) continue;
    ctx.strokeStyle = `rgba(240, 122, 92, ${alpha.toFixed(3)})`;
    ctx.lineWidth = (2 + 5 * alpha) / camera.zoom;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  const head = points[points.length - 1];
  ctx.fillStyle = `rgba(240, 122, 92, ${head.alpha.toFixed(3)})`;
  ctx.beginPath();
  ctx.arc(head.x, head.y, 5 / camera.zoom, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawPathPreview(
  ctx: CanvasRenderingContext2D,
  points: Point[],
  cursor: Point | null,
  camera: Camera
): void {
  if (points.length === 0) return;
  ctx.save();
  ctx.strokeStyle = "#0D9488";
  ctx.lineWidth = 1.5 / camera.zoom;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  if (cursor) ctx.lineTo(cursor.x, cursor.y);
  ctx.stroke();
  ctx.fillStyle = "#0D9488";
  for (const p of points) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 4 / camera.zoom, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Outline + 8 resize handles for a bounds box. `withRotate` adds the
 *  rotate handle above it (nodes only — frames don't rotate). */
function drawBoundsSelection(
  ctx: CanvasRenderingContext2D,
  bounds: Bounds,
  camera: Camera,
  withRotate: boolean
): void {
  const lw = 1.5 / camera.zoom;
  ctx.strokeStyle = "#6965db";
  ctx.lineWidth = lw;
  ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);

  const handles = getHandles(bounds, camera);
  const rotate = handles.find((h) => h.id === "rotate");
  if (withRotate && rotate) {
    ctx.beginPath();
    ctx.moveTo(bounds.x + bounds.width / 2, bounds.y);
    ctx.lineTo(rotate.x, rotate.y);
    ctx.stroke();
  }
  for (const h of handles) {
    if (h.id === "rotate" && !withRotate) continue;
    if (h.id === "rotate") {
      ctx.beginPath();
      ctx.arc(h.x, h.y, h.size / 2, 0, Math.PI * 2);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(h.x - h.size / 2, h.y - h.size / 2, h.size, h.size);
      ctx.strokeRect(h.x - h.size / 2, h.y - h.size / 2, h.size, h.size);
    }
  }
}

function drawSelection(
  ctx: CanvasRenderingContext2D,
  file: DesignFile,
  selection: string[],
  camera: Camera,
  pageId?: string
): void {
  const nodes = absoluteNodes(file, selection, pageId);
  const bounds = selectionBounds(nodes);
  if (!bounds) return;
  drawBoundsSelection(ctx, bounds, camera, true);
}

export function render(
  ctx: CanvasRenderingContext2D,
  file: DesignFile,
  camera: Camera,
  selection: string[],
  viewport: Viewport,
  extras?: RenderExtras
): void {
  ctx.clearRect(0, 0, viewport.width, viewport.height);
  ctx.fillStyle = CANVAS_BG;
  ctx.fillRect(0, 0, viewport.width, viewport.height);
  ctx.save();
  ctx.translate(camera.x, camera.y);
  ctx.scale(camera.zoom, camera.zoom);
  if (extras?.showGrid !== false) drawGrid(ctx, camera, viewport, extras?.hover ?? null);
  for (const page of file.pages) {
    if (extras?.pageId && page.id !== extras.pageId) continue;
    for (const frame of page.frames) {
      drawFrame(ctx, frame, camera, extras?.draft ?? null, extras?.images);
    }
  }
  if (extras?.guides && extras.guides.length > 0) {
    drawGuides(ctx, extras.guides, camera, viewport);
  }
  if (extras?.marquee) {
    drawMarquee(ctx, extras.marquee, camera);
  }
  if (extras?.laser && extras.laser.length > 0) {
    drawLaser(ctx, extras.laser, camera);
  }
  if (extras?.pathPoints && extras.pathPoints.length > 0) {
    drawPathPreview(ctx, extras.pathPoints, extras.pathCursor ?? null, camera);
  }
  drawSelection(ctx, file, selection, camera, extras?.pageId);
  if (extras?.frameSelection) {
    drawBoundsSelection(ctx, extras.frameSelection, camera, false);
  }
  ctx.restore();
}
