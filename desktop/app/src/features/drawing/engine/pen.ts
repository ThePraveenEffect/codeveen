// Freehand pen helpers — pure functions, no DOM.
// A pen stroke is stored as an ordinary "path" node: the renderer
// already smooths path points with quadratic midpoints and hit-testing
// already walks path segments, so the pen needs no new node type —
// only a way to turn raw pointer points into a clean path node.

import type { DesignFile, DesignNode, Frame, Point } from "./types";
import { createNode, defaultNodeName } from "./doc";

/** Minimum distance between recorded points, in canvas units. */
export const PEN_MIN_DIST = 2;

function distToSegment(p: Point, a: Point, b: Point): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
}

/**
 * Ramer–Douglas–Peucker: drop points that add no shape. A raw stroke
 * records a point every ~2 canvas units; simplification keeps the
 * corners and drops the straight runs, so a long stroke stays small.
 */
export function simplifyPoints(points: Point[], tolerance: number): Point[] {
  if (points.length <= 2) return [...points];
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = true;
  keep[points.length - 1] = true;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegment(points[i], points[a], points[b]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > tolerance && idx >= 0) {
      keep[idx] = true;
      stack.push([a, idx], [idx, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Bounding box of page-canvas points, or null when degenerate. */
export function strokeBounds(
  points: Point[]
): { x: number; y: number; width: number; height: number } | null {
  if (points.length < 2) return null;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  const x1 = Math.max(...xs);
  const y1 = Math.max(...ys);
  if (x1 - x0 <= 0 && y1 - y0 <= 0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

type PenPoint = Point & { w: number };

/**
 * Turn raw pointer points into a smooth pen stroke: width follows
 * pointer speed (slow strokes run wider, fast flicks taper — the
 * Excalidraw/Miro pen feel), then two Chaikin corner-cutting passes
 * remove the polygonal jitter raw pointer samples leave behind.
 */
export function smoothStroke(points: Point[]): PenPoint[] {
  if (points.length < 2) return points.map((p) => ({ ...p, w: 1 }));
  // Width from speed: segment length per sample is the speed proxy.
  const widths: number[] = points.map((p, i) => {
    if (i === 0) return 1;
    const d = Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y);
    return Math.max(0.45, Math.min(1.7, 2.4 - d * 0.09));
  });
  // Smooth the widths so the stroke doesn't pulse.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < widths.length - 1; i++) {
      widths[i] = (widths[i - 1] + widths[i] * 2 + widths[i + 1]) / 4;
    }
  }
  let pts: PenPoint[] = points.map((p, i) => ({ x: p.x, y: p.y, w: widths[i] }));
  for (let pass = 0; pass < 2; pass++) {
    const next: PenPoint[] = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      next.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25, w: a.w * 0.75 + b.w * 0.25 });
      next.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75, w: a.w * 0.25 + b.w * 0.75 });
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }
  return pts;
}

/**
 * Build the committed path node for a pen stroke. Points are in page
 * canvas units, drawn inside `frame`. Returns null for a degenerate
 * stroke (a tap with no movement). Points are stored relative to the
 * node's own origin, like every other path node.
 */
export function buildPenNode(
  points: Point[],
  frame: Frame,
  doc: DesignFile
): DesignNode | null {
  const smoothed = smoothStroke(simplifyPoints(points, 1.2));
  const box = strokeBounds(smoothed);
  if (!box) return null;
  const node = createNode(
    "path",
    box.x - frame.x,
    box.y - frame.y,
    Math.max(1, box.width),
    Math.max(1, box.height),
    defaultNodeName(doc, "path")
  );
  node.points = smoothed.map((p) => ({ x: p.x - box.x, y: p.y - box.y, w: p.w }));
  node.fill = "";
  node.stroke = "#F4F4F7";
  node.strokeWidth = 2;
  return node;
}

/** Live preview node while the pen is still down (not saved). */
export function buildPenDraft(
  points: Point[],
  frame: Frame
): DesignNode | null {
  const smoothed = smoothStroke(simplifyPoints(points, 1.2));
  const box = strokeBounds(smoothed);
  if (!box) return null;
  const node = createNode(
    "path",
    box.x - frame.x,
    box.y - frame.y,
    Math.max(1, box.width),
    Math.max(1, box.height),
    "Pen"
  );
  node.points = smoothed.map((p) => ({ x: p.x - box.x, y: p.y - box.y, w: p.w }));
  node.fill = "";
  node.stroke = "#F4F4F7";
  node.strokeWidth = 2;
  node.id = "pen-draft";
  return node;
}
