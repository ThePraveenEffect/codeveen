// Snapping + alignment guides — our own code, LLD Canvas v1.
// While a selection is dragged, its edges/centre snap to the edges/centres
// of other shapes (same frame) and the frame itself. Returns the adjusted
// delta and the pink guide lines to draw. Pure functions, Node-testable.

import type { Bounds, Point } from "./types";

export interface Guide {
  /** "v" = vertical line at x, "h" = horizontal line at y. */
  orientation: "v" | "h";
  /** Position of the guide line, in page canvas units. */
  value: number;
  /** Line extent, in page canvas units. */
  from: number;
  to: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  guides: Guide[];
}

function edgesX(b: Bounds): number[] {
  return [b.x, b.x + b.width / 2, b.x + b.width];
}

function edgesY(b: Bounds): number[] {
  return [b.y, b.y + b.height / 2, b.y + b.height];
}

/**
 * Snap `moving` (the selection bounds after the raw drag delta) against
 * `others`. `threshold` is in canvas units. Returns the corrected delta
 * and the guides to draw.
 */
export function computeSnap(
  moving: Bounds,
  others: Bounds[],
  threshold = 5
): SnapResult {
  let bestDx = 0;
  let bestDy = 0;
  let bestAbsX = Infinity;
  let bestAbsY = Infinity;
  let guideX: Guide | null = null;
  let guideY: Guide | null = null;

  const mX = edgesX(moving);
  const mY = edgesY(moving);
  for (const other of others) {
    for (const ox of edgesX(other)) {
      for (const mx of mX) {
        const d = ox - mx;
        if (Math.abs(d) <= threshold && Math.abs(d) < bestAbsX) {
          bestAbsX = Math.abs(d);
          bestDx = d;
          guideX = {
            orientation: "v",
            value: ox,
            from: Math.min(moving.y, other.y),
            to: Math.max(moving.y + moving.height, other.y + other.height),
          };
        }
      }
    }
    for (const oy of edgesY(other)) {
      for (const my of mY) {
        const d = oy - my;
        if (Math.abs(d) <= threshold && Math.abs(d) < bestAbsY) {
          bestAbsY = Math.abs(d);
          bestDy = d;
          guideY = {
            orientation: "h",
            value: oy,
            from: Math.min(moving.x, other.x),
            to: Math.max(moving.x + moving.width, other.x + other.width),
          };
        }
      }
    }
  }

  const guides: Guide[] = [];
  if (guideX) guides.push(guideX);
  if (guideY) guides.push(guideY);
  return { dx: bestDx, dy: bestDy, guides };
}

/** Snap a single point (used for the path tool preview, if needed). */
export function snapPoint(
  p: Point,
  others: Bounds[],
  threshold = 5
): Point {
  const r = computeSnap(
    { x: p.x, y: p.y, width: 0, height: 0 },
    others,
    threshold
  );
  return { x: p.x + r.dx, y: p.y + r.dy };
}
