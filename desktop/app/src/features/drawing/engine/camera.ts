// Camera (pan + zoom) — our own code, LLD section 1.
// Every mouse position goes through screenToCanvas before we use it.

import type { Bounds, Camera, Page, Point } from "./types";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Screen pixels (relative to the canvas element) -> canvas units. */
export function screenToCanvas(p: Point, camera: Camera): Point {
  return {
    x: (p.x - camera.x) / camera.zoom,
    y: (p.y - camera.y) / camera.zoom,
  };
}

/** Canvas units -> screen pixels (relative to the canvas element). */
export function canvasToScreen(p: Point, camera: Camera): Point {
  return {
    x: p.x * camera.zoom + camera.x,
    y: p.y * camera.zoom + camera.y,
  };
}

/**
 * Zoom around the cursor: the canvas point under the cursor stays under
 * the cursor after the zoom.
 */
export function zoomAroundCursor(
  camera: Camera,
  cursorScreen: Point,
  factor: number
): Camera {
  const nextZoom = clamp(camera.zoom * factor, 0.1, 8);
  const before = screenToCanvas(cursorScreen, camera);
  return {
    zoom: nextZoom,
    x: camera.x + before.x * (camera.zoom - nextZoom),
    y: camera.y + before.y * (camera.zoom - nextZoom),
  };
}

/** Fit a frame into the viewport with padding, centred. */
export function fitFrameToViewport(
  frame: { x: number; y: number; width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
  padding: number
): Camera {
  const zoom = Math.min(
    viewportWidth / (frame.width + padding * 2),
    viewportHeight / (frame.height + padding * 2),
    1.5
  );
  return {
    zoom,
    x: (viewportWidth - frame.width * zoom) / 2 - frame.x * zoom,
    y: (viewportHeight - frame.height * zoom) / 2 - frame.y * zoom,
  };
}

/**
 * Union bounds of everything on a page, or null when the page is empty.
 * The default "Canvas" frame is infinite (transparent background): its
 * own box is not content, so bounds come from the nodes themselves.
 * Real frames (artboards with a background) count as content too.
 */
export function isInfiniteFrame(frame: { background: string }): boolean {
  return frame.background === "transparent" || frame.background === "";
}

export function pageContentBounds(page: Page): Bounds | null {
  let out: Bounds | null = null;
  const grow = (b: Bounds) => {
    if (!out) {
      out = { ...b };
      return;
    }
    const x = Math.min(out.x, b.x);
    const y = Math.min(out.y, b.y);
    out = {
      x,
      y,
      width: Math.max(out.x + out.width, b.x + b.width) - x,
      height: Math.max(out.y + out.height, b.y + b.height) - y,
    };
  };
  for (const frame of page.frames) {
    if (!isInfiniteFrame(frame)) {
      grow({ x: frame.x, y: frame.y, width: frame.width, height: frame.height });
    }
    for (const n of frame.nodes) {
      if (n.hidden) continue;
      grow({ x: n.x + frame.x, y: n.y + frame.y, width: n.width, height: n.height });
    }
  }
  return out;
}

/**
 * True when at least a meaningful chunk of `a` is inside `b`: the overlap
 * must be >= 40 canvas units in both dimensions — or the whole of `a`
 * when `a` is smaller than that, so tiny content still counts as visible.
 * Used for the "lost on the canvas" check: a bare sliver of a frame
 * peeking in at the edge does not count as found.
 */
export function boundsVisible(a: Bounds, b: Bounds): boolean {
  const ix = Math.max(
    0,
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  );
  const iy = Math.max(
    0,
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  );
  return ix >= Math.min(40, a.width) && iy >= Math.min(40, a.height);
}
