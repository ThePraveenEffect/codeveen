// Arrow bindings — Excalidraw's core diagram trick: an arrow can be
// bound to a shape at either end. When the shape moves or resizes,
// the bound endpoint follows it to the shape's edge, so diagrams stay
// connected while you rearrange them. Pure functions, no DOM.

import type { Bounds, DesignFile, DesignNode, Point } from "./types";

const BINDABLE = new Set(["rect", "ellipse", "diamond", "triangle"]);

/** Absolute (page-canvas) bounds of a node, or null when missing. */
export function nodeAbsBounds(
  doc: DesignFile,
  nodeId: string
): { bounds: Bounds; node: DesignNode } | null {
  for (const page of doc.pages) {
    for (const frame of page.frames) {
      const node = frame.nodes.find((n) => n.id === nodeId);
      if (node) {
        return {
          node,
          bounds: {
            x: node.x + frame.x,
            y: node.y + frame.y,
            width: node.width,
            height: node.height,
          },
        };
      }
    }
  }
  return null;
}

/**
 * Point where the ray from the bounds centre toward `toward` exits the
 * bounds (grown by `gap`, so the arrow tip stops just off the shape).
 */
export function edgePoint(bounds: Bounds, toward: Point, gap = 6): Point {
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const hw = bounds.width / 2 + gap;
  const hh = bounds.height / 2 + gap;
  const scale = Math.min(
    dx !== 0 ? hw / Math.abs(dx) : Infinity,
    dy !== 0 ? hh / Math.abs(dy) : Infinity
  );
  return { x: cx + dx * scale, y: cy + dy * scale };
}

/**
 * Topmost bindable shape at a page point (bounds grown by `margin`,
 * so dropping an arrow end near a shape still binds). Returns its id.
 */
export function bindTargetAt(
  doc: DesignFile,
  pt: Point,
  excludeId?: string,
  margin = 16
): string | null {
  for (let pi = doc.pages.length - 1; pi >= 0; pi--) {
    const page = doc.pages[pi];
    for (let fi = page.frames.length - 1; fi >= 0; fi--) {
      const frame = page.frames[fi];
      for (let ni = frame.nodes.length - 1; ni >= 0; ni--) {
        const node = frame.nodes[ni];
        if (node.hidden || node.id === excludeId) continue;
        if (!BINDABLE.has(node.type)) continue;
        const x = node.x + frame.x - margin;
        const y = node.y + frame.y - margin;
        if (
          pt.x >= x &&
          pt.x <= x + node.width + margin * 2 &&
          pt.y >= y &&
          pt.y <= y + node.height + margin * 2
        ) {
          return node.id;
        }
      }
    }
  }
  return null;
}

/**
 * Recompute every bound arrow endpoint from its shapes' current
 * positions. Bindings whose shape was deleted are dropped (the arrow
 * becomes a free arrow where it is). Returns a new doc; when nothing
 * is bound the input doc is returned untouched.
 */
export function recomputeBindings(doc: DesignFile): DesignFile {
  let anyBound = false;
  for (const page of doc.pages)
    for (const frame of page.frames)
      for (const n of frame.nodes)
        if ((n.type === "arrow" || n.type === "line") && (n.startBinding || n.endBinding))
          anyBound = true;
  if (!anyBound) return doc;

  const next: DesignFile = structuredClone(doc);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (const node of frame.nodes) {
        if (node.type !== "arrow" && node.type !== "line") continue;
        if (!node.startBinding && !node.endBinding) continue;
        if (node.startBinding && node.startBinding === node.endBinding) continue;

        const pts = node.points ?? [
          { x: 0, y: 0 },
          { x: node.width, y: node.height },
        ];
        const freeStart: Point = {
          x: node.x + frame.x + pts[0].x,
          y: node.y + frame.y + pts[0].y,
        };
        const freeEnd: Point = {
          x: node.x + frame.x + pts[pts.length - 1].x,
          y: node.y + frame.y + pts[pts.length - 1].y,
        };

        const startTarget = node.startBinding
          ? nodeAbsBounds(next, node.startBinding)
          : null;
        const endTarget = node.endBinding
          ? nodeAbsBounds(next, node.endBinding)
          : null;
        if (node.startBinding && !startTarget) node.startBinding = undefined;
        if (node.endBinding && !endTarget) node.endBinding = undefined;
        if (!startTarget && !endTarget) continue;

        const startCentre = startTarget
          ? {
              x: startTarget.bounds.x + startTarget.bounds.width / 2,
              y: startTarget.bounds.y + startTarget.bounds.height / 2,
            }
          : freeStart;
        const endCentre = endTarget
          ? {
              x: endTarget.bounds.x + endTarget.bounds.width / 2,
              y: endTarget.bounds.y + endTarget.bounds.height / 2,
            }
          : freeEnd;

        const startAbs = startTarget
          ? edgePoint(startTarget.bounds, endCentre)
          : freeStart;
        const endAbs = endTarget
          ? edgePoint(endTarget.bounds, startCentre)
          : freeEnd;

        const x = Math.min(startAbs.x, endAbs.x) - frame.x;
        const y = Math.min(startAbs.y, endAbs.y) - frame.y;
        node.x = Math.round(x);
        node.y = Math.round(y);
        node.width = Math.max(1, Math.round(Math.abs(endAbs.x - startAbs.x)));
        node.height = Math.max(1, Math.round(Math.abs(endAbs.y - startAbs.y)));
        node.points = [
          { x: Math.round(startAbs.x - frame.x - node.x), y: Math.round(startAbs.y - frame.y - node.y) },
          { x: Math.round(endAbs.x - frame.x - node.x), y: Math.round(endAbs.y - frame.y - node.y) },
        ];
      }
    }
  }
  return next;
}

/**
 * Moving a bound arrow on its own detaches it (Excalidraw behaviour):
 * clear bindings on arrows in `movingIds` whose shapes are not moving
 * with them. Moving a shape keeps its arrows bound — they follow.
 */
export function stripBindingsForMove(
  doc: DesignFile,
  movingIds: string[]
): DesignFile {
  const moving = new Set(movingIds);
  let changed = false;
  const next: DesignFile = structuredClone(doc);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (const node of frame.nodes) {
        if (node.type !== "arrow" && node.type !== "line") continue;
        if (!moving.has(node.id)) continue;
        if (node.startBinding && !moving.has(node.startBinding)) {
          node.startBinding = undefined;
          changed = true;
        }
        if (node.endBinding && !moving.has(node.endBinding)) {
          node.endBinding = undefined;
          changed = true;
        }
      }
    }
  }
  return changed ? next : doc;
}
