// Align + distribute — our own code, LLD Canvas v1. Pure functions.
// Alignment is relative to the bounding box of the whole selection;
// distribution keeps the first and last nodes fixed and spaces the
// middles evenly by their bounding boxes.

import type { DesignFile } from "./types";
import { absoluteNodes, selectionBounds } from "./selection";

export type AlignEdge =
  | "left"
  | "centerX"
  | "right"
  | "top"
  | "middleY"
  | "bottom";

export function alignNodes(
  doc: DesignFile,
  selection: string[],
  edge: AlignEdge
): DesignFile {
  const nodes = absoluteNodes(doc, selection);
  if (nodes.length < 2) return doc;
  const bounds = selectionBounds(nodes);
  if (!bounds) return doc;
  const next: DesignFile = structuredClone(doc);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (let i = 0; i < frame.nodes.length; i++) {
        const node = frame.nodes[i];
        const abs = byId.get(node.id);
        if (!abs || abs.frameId !== frame.id) continue;
        const ax = abs.x;
        const ay = abs.y;
        let nx = ax;
        let ny = ay;
        switch (edge) {
          case "left":
            nx = bounds.x;
            break;
          case "centerX":
            nx = bounds.x + bounds.width / 2 - abs.width / 2;
            break;
          case "right":
            nx = bounds.x + bounds.width - abs.width;
            break;
          case "top":
            ny = bounds.y;
            break;
          case "middleY":
            ny = bounds.y + bounds.height / 2 - abs.height / 2;
            break;
          case "bottom":
            ny = bounds.y + bounds.height - abs.height;
            break;
        }
        frame.nodes[i] = {
          ...node,
          x: nx - frame.x,
          y: ny - frame.y,
        };
      }
    }
  }
  return next;
}

export function distributeNodes(
  doc: DesignFile,
  selection: string[],
  axis: "x" | "y"
): DesignFile {
  const nodes = absoluteNodes(doc, selection);
  if (nodes.length < 3) return doc;
  const sorted = [...nodes].sort((a, b) =>
    axis === "x" ? a.x - b.x : a.y - b.y
  );
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const total = (
    axis === "x"
      ? last.x + last.width - first.x
      : last.y + last.height - first.y
  );
  const used = sorted.reduce(
    (sum, n) => sum + (axis === "x" ? n.width : n.height),
    0
  );
  const gap = (total - used) / (sorted.length - 1);
  if (gap < 0) return doc;

  const positions = new Map<string, number>();
  let cursor =
    axis === "x" ? first.x + first.width + gap : first.y + first.height + gap;
  for (let i = 1; i < sorted.length - 1; i++) {
    positions.set(sorted[i].id, cursor);
    cursor += (axis === "x" ? sorted[i].width : sorted[i].height) + gap;
  }

  const next: DesignFile = structuredClone(doc);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (let i = 0; i < frame.nodes.length; i++) {
        const node = frame.nodes[i];
        const pos = positions.get(node.id);
        if (pos === undefined) continue;
        frame.nodes[i] =
          axis === "x"
            ? { ...node, x: pos - frame.x }
            : { ...node, y: pos - frame.y };
      }
    }
  }
  return next;
}
