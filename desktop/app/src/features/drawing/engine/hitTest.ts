// Hit-testing (what did the mouse click?) — our own math, LLD section 3.
// Nodes are tested topmost-first (last drawn = first tested).
// The point `p` is in page canvas units; node coords are frame-relative,
// so we subtract the frame offset before testing.
// Canvas v1: line/arrow/path hit by distance to the segment, star/polygon
// by bounding box, locked nodes are skipped unless asked for.

import type { DesignFile, DesignNode, Frame, Point } from "./types";
import { isInfiniteFrame } from "./camera";

/** Rotate point `p` around `center` by `degrees` (positive = clockwise). */
function rotatePoint(p: Point, center: Point, degrees: number): Point {
  const rad = (degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = p.x - center.x;
  const dy = p.y - center.y;
  return {
    x: center.x + dx * cos - dy * sin,
    y: center.y + dx * sin + dy * cos,
  };
}

/** Distance from point `p` to the segment a–b. */
function distToSegment(p: Point, a: Point, b: Point): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * vx;
  const cy = a.y + t * vy;
  return Math.hypot(p.x - cx, p.y - cy);
}

/** Is canvas point `p` (frame-relative) inside this node? */
export function pointInNode(p: Point, node: DesignNode): boolean {
  const center = {
    x: node.x + node.width / 2,
    y: node.y + node.height / 2,
  };
  // With rotation, rotate the point back first so the box is axis-aligned.
  const local = node.rotation
    ? rotatePoint(p, center, -node.rotation)
    : p;

  if (node.type === "ellipse") {
    const rx = node.width / 2;
    const ry = node.height / 2;
    if (rx === 0 || ry === 0) return false;
    const dx = (local.x - center.x) / rx;
    const dy = (local.y - center.y) / ry;
    return dx * dx + dy * dy <= 1;
  }

  if (node.type === "line" || node.type === "arrow") {
    const pts = node.points ?? [
      { x: 0, y: 0 },
      { x: node.width, y: node.height },
    ];
    if (pts.length < 2) return false;
    if (node.arrowKind === "curved" && pts.length >= 3) {
      // Sample the quadratic curve (start, control, end).
      const a = { x: node.x + pts[0].x, y: node.y + pts[0].y };
      const c = { x: node.x + pts[1].x, y: node.y + pts[1].y };
      const b = { x: node.x + pts[2].x, y: node.y + pts[2].y };
      let prev = a;
      for (let i = 1; i <= 12; i++) {
        const t = i / 12;
        const q = {
          x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
          y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
        };
        if (distToSegment(local, prev, q) <= 8) return true;
        prev = q;
      }
      return false;
    }
    // Straight, double and elbow arrows: check every polyline segment.
    for (let i = 0; i < pts.length - 1; i++) {
      const a = { x: node.x + pts[i].x, y: node.y + pts[i].y };
      const b = { x: node.x + pts[i + 1].x, y: node.y + pts[i + 1].y };
      if (distToSegment(local, a, b) <= 8) return true;
    }
    return false;
  }

  if (node.type === "path") {
    const pts = node.points ?? [];
    if (pts.length < 2) return false;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = { x: node.x + pts[i].x, y: node.y + pts[i].y };
      const b = { x: node.x + pts[i + 1].x, y: node.y + pts[i + 1].y };
      if (distToSegment(local, a, b) <= 6) return true;
    }
    if (node.closed) {
      const a = {
        x: node.x + pts[pts.length - 1].x,
        y: node.y + pts[pts.length - 1].y,
      };
      const b = { x: node.x + pts[0].x, y: node.y + pts[0].y };
      if (distToSegment(local, a, b) <= 6) return true;
    }
    return false;
  }

  // rect, text, image, star, polygon: bounding box.
  return (
    local.x >= node.x &&
    local.x <= node.x + node.width &&
    local.y >= node.y &&
    local.y <= node.y + node.height
  );
}

export interface Hit {
  frameId: string;
  node: DesignNode;
}

export interface HitOptions {
  /** When false (default), locked nodes are never hit on the canvas. */
  includeLocked?: boolean;
}

/** Topmost node under canvas point `p`, or null. When `pageId` is given,
 *  only that page is searched (multi-page: the canvas shows one page). */
export function hitTest(
  p: Point,
  file: DesignFile,
  opts?: HitOptions & { pageId?: string }
): Hit | null {
  const includeLocked = opts?.includeLocked ?? false;
  for (let pi = file.pages.length - 1; pi >= 0; pi--) {
    const page = file.pages[pi];
    if (opts?.pageId && page.id !== opts.pageId) continue;
    for (let fi = page.frames.length - 1; fi >= 0; fi--) {
      const frame = page.frames[fi];
      for (let ni = frame.nodes.length - 1; ni >= 0; ni--) {
        const node = frame.nodes[ni];
        if (node.hidden) continue;
        if (node.locked && !includeLocked) continue;
        const local = { x: p.x - frame.x, y: p.y - frame.y };
        if (pointInNode(local, node)) {
          return { frameId: frame.id, node };
        }
      }
    }
  }
  return null;
}

/** Topmost frame containing canvas point `p`, or null. */
export function frameAtPoint(
  p: Point,
  file: DesignFile,
  pageId?: string
): Frame | null {
  for (let pi = file.pages.length - 1; pi >= 0; pi--) {
    const page = file.pages[pi];
    if (pageId && page.id !== pageId) continue;
    for (let fi = page.frames.length - 1; fi >= 0; fi--) {
      const frame = page.frames[fi];
      if (
        p.x >= frame.x &&
        p.x <= frame.x + frame.width &&
        p.y >= frame.y &&
        p.y <= frame.y + frame.height
      ) {
        return frame;
      }
    }
  }
  return null;
}

/**
 * Topmost frame whose BORDER (or name label above it) is under `p`, or
 * null. `tolerance` is in canvas units — pass ~8/zoom so the grab zone
 * feels the same on screen at any zoom. Clicking a frame border selects
 * the frame itself (the Figma behaviour) instead of starting a marquee.
 */
export function frameBorderAtPoint(
  p: Point,
  file: DesignFile,
  tolerance: number,
  pageId?: string
): Frame | null {
  for (let pi = file.pages.length - 1; pi >= 0; pi--) {
    const page = file.pages[pi];
    if (pageId && page.id !== pageId) continue;
    for (let fi = page.frames.length - 1; fi >= 0; fi--) {
      const frame = page.frames[fi];
      if (isInfiniteFrame(frame)) continue;
      const nearLeft = Math.abs(p.x - frame.x) <= tolerance;
      const nearRight = Math.abs(p.x - (frame.x + frame.width)) <= tolerance;
      const nearTop = Math.abs(p.y - frame.y) <= tolerance;
      const nearBottom =
        Math.abs(p.y - (frame.y + frame.height)) <= tolerance;
      const withinX =
        p.x >= frame.x - tolerance && p.x <= frame.x + frame.width + tolerance;
      const withinY =
        p.y >= frame.y - tolerance &&
        p.y <= frame.y + frame.height + tolerance;
      const onBorder =
        (withinX && (nearTop || nearBottom)) ||
        (withinY && (nearLeft || nearRight));
      // Name label: the strip above the frame where its name is drawn.
      const onLabel =
        p.y >= frame.y - 24 &&
        p.y < frame.y &&
        p.x >= frame.x &&
        p.x <= frame.x + frame.width;
      if (onBorder || onLabel) return frame;
    }
  }
  return null;
}
