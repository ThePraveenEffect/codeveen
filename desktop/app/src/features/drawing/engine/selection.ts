// Selection + handles — our own code, LLD section 4.
// Nodes live frame-relative in the document; selection math works in
// absolute (page) coordinates, and writes back frame-relative.

import type { Bounds, Camera, DesignFile, DesignNode, Point } from "./types";
import { canvasToScreen } from "./camera";
import { recomputeBindings } from "./bindings";

export type HandleId =
  | "nw"
  | "n"
  | "ne"
  | "e"
  | "se"
  | "s"
  | "sw"
  | "w"
  | "rotate";

export interface Handle {
  id: HandleId;
  /** Centre of the handle, in page canvas units. */
  x: number;
  y: number;
  /** Handle size in page canvas units (so it stays the same on screen). */
  size: number;
}

/** A node with its position converted to absolute (page) coordinates. */
export interface AbsoluteNode extends DesignNode {
  frameId: string;
}

export function absoluteNodes(
  file: DesignFile,
  selection: string[],
  pageId?: string
): AbsoluteNode[] {
  const out: AbsoluteNode[] = [];
  for (const page of file.pages) {
    if (pageId && page.id !== pageId) continue;
    for (const frame of page.frames) {
      for (const node of frame.nodes) {
        if (selection.includes(node.id)) {
          out.push({
            ...node,
            x: node.x + frame.x,
            y: node.y + frame.y,
            frameId: frame.id,
          });
        }
      }
    }
  }
  return out;
}

/** Write updated absolute nodes back into a cloned document. */
function applyAbsoluteNodes(
  doc: DesignFile,
  updated: AbsoluteNode[]
): DesignFile {
  const next: DesignFile = structuredClone(doc);
  const byId = new Map(updated.map((n) => [n.id, n]));
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (let i = 0; i < frame.nodes.length; i++) {
        const replacement = byId.get(frame.nodes[i].id);
        if (replacement && replacement.frameId === frame.id) {
          frame.nodes[i] = {
            ...replacement,
            x: replacement.x - frame.x,
            y: replacement.y - frame.y,
          };
        }
      }
    }
  }
  return next;
}

/**
 * Axis-aligned bounding box of the given (absolute) nodes, taking each
 * node's rotation into account.
 */
export function selectionBounds(nodes: DesignNode[]): Bounds | null {
  if (nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    const cx = n.x + n.width / 2;
    const cy = n.y + n.height / 2;
    const rad = (n.rotation * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const hw = (n.width * cos + n.height * sin) / 2;
    const hh = (n.width * sin + n.height * cos) / 2;
    minX = Math.min(minX, cx - hw);
    maxX = Math.max(maxX, cx + hw);
    minY = Math.min(minY, cy - hh);
    maxY = Math.max(maxY, cy + hh);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** The 8 resize handles + 1 rotate handle for a selection box. */
export function getHandles(bounds: Bounds, camera: Camera): Handle[] {
  const size = 8 / camera.zoom;
  const { x, y, width, height } = bounds;
  const cx = x + width / 2;
  const cy = y + height / 2;
  return [
    { id: "nw", x, y, size },
    { id: "n", x: cx, y, size },
    { id: "ne", x: x + width, y, size },
    { id: "e", x: x + width, y: cy, size },
    { id: "se", x: x + width, y: y + height, size },
    { id: "s", x: cx, y: y + height, size },
    { id: "sw", x, y: y + height, size },
    { id: "w", x, y: cy, size },
    { id: "rotate", x: cx, y: y - 28 / camera.zoom, size },
  ];
}

/** Which handle (if any) is under a screen point? Rotate checked first. */
export function handleAtPoint(
  screenPoint: Point,
  bounds: Bounds,
  camera: Camera
): HandleId | null {
  const handles = getHandles(bounds, camera);
  for (const handle of handles) {
    const screen = canvasToScreen({ x: handle.x, y: handle.y }, camera);
    if (
      Math.abs(screenPoint.x - screen.x) <= 7 &&
      Math.abs(screenPoint.y - screen.y) <= 7
    ) {
      return handle.id;
    }
  }
  return null;
}

/** Move every selected node by a canvas delta. Locked nodes stay put. */
export function moveNodes(
  doc: DesignFile,
  selection: string[],
  delta: Point,
  pageId?: string
): DesignFile {
  const nodes = absoluteNodes(doc, selection, pageId).filter((n) => !n.locked);
  if (nodes.length === 0) return doc;
  const moved = nodes.map((n) => ({
    ...n,
    x: n.x + delta.x,
    y: n.y + delta.y,
  }));
  return applyAbsoluteNodes(doc, moved);
}

function rotateDelta(delta: Point, degrees: number): Point {
  const rad = (degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: delta.x * cos - delta.y * sin,
    y: delta.x * sin + delta.y * cos,
  };
}

/** Scale a node's local points by (sx, sy). Line/arrow/path geometry
 *  lives in `points`, so resizing the box must scale the points too —
 *  otherwise the drawn line never changes (the old arrow-resize bug). */
export function scalePoints(
  points: Point[] | undefined,
  sx: number,
  sy: number
): Point[] | undefined {
  if (!points) return undefined;
  return points.map((p) => ({ x: p.x * sx, y: p.y * sy }));
}

/** Resize one node, rotation-aware: the corner opposite the dragged handle stays fixed. */
function resizeSingleNode(
  node: AbsoluteNode,
  handle: HandleId,
  pointerStart: Point,
  pointerNow: Point,
  keepRatio: boolean
): AbsoluteNode {
  const rot = (node.rotation * Math.PI) / 180;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  // Pointer movement expressed in the node's own (unrotated) axes.
  const dx = pointerNow.x - pointerStart.x;
  const dy = pointerNow.y - pointerStart.y;
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;

  let x = node.x;
  let y = node.y;
  let w = node.width;
  let h = node.height;
  switch (handle) {
    case "e":
      w = w + lx;
      break;
    case "w":
      w = w - lx;
      x = x + lx;
      break;
    case "s":
      h = h + ly;
      break;
    case "n":
      h = h - ly;
      y = y + ly;
      break;
    case "se":
      w = w + lx;
      h = h + ly;
      break;
    case "sw":
      w = w - lx;
      h = h + ly;
      x = x + lx;
      break;
    case "ne":
      w = w + lx;
      h = h - ly;
      y = y + ly;
      break;
    case "nw":
      w = w - lx;
      h = h - ly;
      x = x + lx;
      y = y + ly;
      break;
    default:
      break;
  }

  if (
    keepRatio &&
    (handle === "se" || handle === "sw" || handle === "ne" || handle === "nw")
  ) {
    const scale = Math.max(w / node.width, h / node.height);
    const newW = node.width * scale;
    const newH = node.height * scale;
    if (handle === "sw" || handle === "nw") x = node.x + (node.width - newW);
    if (handle === "ne" || handle === "nw") y = node.y + (node.height - newH);
    w = newW;
    h = newH;
  }

  // Lines, arrows and paths can be thin (a horizontal arrow is 2 tall),
  // so their minimum box size is 1 — the old min of 8 warped them.
  const minDim = node.points ? 1 : 8;
  w = Math.max(minDim, w);
  h = Math.max(minDim, h);

  // Scale the local points with the box, so a diagonal arrow stays
  // diagonal and just gets bigger/smaller.
  const sx = node.width === 0 ? 1 : w / node.width;
  const sy = node.height === 0 ? 1 : h / node.height;
  const points = scalePoints(node.points, sx, sy);

  // New centre in the node's local axes -> back to page coordinates.
  const oldCx = node.x + node.width / 2;
  const oldCy = node.y + node.height / 2;
  const newCxLocal = x + w / 2;
  const newCyLocal = y + h / 2;
  const dcx = newCxLocal - oldCx;
  const dcy = newCyLocal - oldCy;
  const pcx = oldCx + dcx * cos - dcy * sin;
  const pcy = oldCy + dcx * sin + dcy * cos;
  const out: AbsoluteNode = {
    ...node,
    x: pcx - w / 2,
    y: pcy - h / 2,
    width: w,
    height: h,
  };
  if (points) out.points = points;
  return out;
}

/** Resize the selection box itself (axis-aligned), for multi-select.
 *  Also reused for frame resize drags. */
export function resizeBounds(
  bounds: Bounds,
  handle: HandleId,
  pointerStart: Point,
  pointerNow: Point
): Bounds {
  const dx = pointerNow.x - pointerStart.x;
  const dy = pointerNow.y - pointerStart.y;
  let { x, y, width, height } = bounds;
  switch (handle) {
    case "e":
      width += dx;
      break;
    case "w":
      width -= dx;
      x += dx;
      break;
    case "s":
      height += dy;
      break;
    case "n":
      height -= dy;
      y += dy;
      break;
    case "se":
      width += dx;
      height += dy;
      break;
    case "sw":
      width -= dx;
      height += dy;
      x += dx;
      break;
    case "ne":
      width += dx;
      height -= dy;
      y += dy;
      break;
    case "nw":
      width -= dx;
      height -= dy;
      x += dx;
      y += dy;
      break;
    default:
      break;
  }
  return {
    x,
    y,
    width: Math.max(8, width),
    height: Math.max(8, height),
  };
}

/** Resize the selection by dragging a handle. Locked nodes stay put. */
export function resizeNodes(
  doc: DesignFile,
  selection: string[],
  handle: HandleId,
  startBounds: Bounds,
  pointerStart: Point,
  pointerNow: Point,
  keepRatio: boolean,
  pageId?: string
): DesignFile {
  const nodes = absoluteNodes(doc, selection, pageId).filter((n) => !n.locked);
  if (nodes.length === 0) return doc;
  if (nodes.length === 1) {
    return applyAbsoluteNodes(doc, [
      resizeSingleNode(nodes[0], handle, pointerStart, pointerNow, keepRatio),
    ]);
  }
  const nextBounds = resizeBounds(startBounds, handle, pointerStart, pointerNow);
  const scaleX = nextBounds.width / startBounds.width;
  const scaleY = nextBounds.height / startBounds.height;
  const scaled = nodes.map((n) => ({
    ...n,
    x: nextBounds.x + (n.x - startBounds.x) * scaleX,
    y: nextBounds.y + (n.y - startBounds.y) * scaleY,
    width: n.width * scaleX,
    height: n.height * scaleY,
    points: scalePoints(n.points, scaleX, scaleY),
  }));
  return applyAbsoluteNodes(doc, scaled);
}

/** Rotate every selected node around `center` by the pointer's angle change. Locked nodes stay put. */
export function rotateNodes(
  doc: DesignFile,
  selection: string[],
  center: Point,
  angleStartDeg: number,
  angleNowDeg: number,
  pageId?: string
): DesignFile {
  const delta = angleNowDeg - angleStartDeg;
  const nodes = absoluteNodes(doc, selection, pageId).filter((n) => !n.locked);
  if (nodes.length === 0) return doc;
  const rotated = nodes.map((n) => {
    const cx = n.x + n.width / 2;
    const cy = n.y + n.height / 2;
    const moved = rotateDelta({ x: cx - center.x, y: cy - center.y }, delta);
    return {
      ...n,
      x: center.x + moved.x - n.width / 2,
      y: center.y + moved.y - n.height / 2,
      rotation: n.rotation + delta,
    };
  });
  return applyAbsoluteNodes(doc, rotated);
}

/** Flip the selection horizontally or vertically (Excalidraw flip).
 *  Point-based geometry (line/arrow/path) mirrors its local points,
 *  so bound arrow endpoints stay correct after re-binding; bbox
 *  shapes toggle flipX/flipY, rendered as a centre mirror. Plain
 *  text is never mirrored (glyphs would read backwards). */
export function flipNodes(
  doc: DesignFile,
  selection: string[],
  axis: "x" | "y",
  pageId?: string
): DesignFile {
  const nodes = absoluteNodes(doc, selection, pageId).filter((n) => !n.locked);
  if (nodes.length === 0) return doc;
  const flipped = nodes.map((n) => {
    if (n.type === "text") return n;
    if (n.points && n.points.length > 0 && (n.type === "line" || n.type === "arrow" || n.type === "path")) {
      return {
        ...n,
        points: n.points.map((p) => ({
          ...p,
          x: axis === "x" ? n.width - p.x : p.x,
          y: axis === "y" ? n.height - p.y : p.y,
        })),
      };
    }
    return axis === "x" ? { ...n, flipX: !n.flipX } : { ...n, flipY: !n.flipY };
  });
  return recomputeBindings(applyAbsoluteNodes(doc, flipped));
}

/** Ids of nodes (in one frame) whose bounds intersect `box`. Locked nodes are skipped. */
export function nodesIntersecting(
  doc: DesignFile,
  box: Bounds,
  pageId?: string
): string[] {
  const out: string[] = [];
  for (const page of doc.pages) {
    if (pageId && page.id !== pageId) continue;
    for (const frame of page.frames) {
      for (const node of frame.nodes) {
        if (node.locked || node.hidden) continue;
        const ax = node.x + frame.x;
        const ay = node.y + frame.y;
        const intersects =
          ax < box.x + box.width &&
          ax + node.width > box.x &&
          ay < box.y + box.height &&
          ay + node.height > box.y;
        if (intersects) out.push(node.id);
      }
    }
  }
  return out;
}
