// Z-order — our own code, LLD Canvas v1. Pure functions.
// Nodes are drawn in list order (later = on top), so z-order is just
// reordering a frame's node list.

import type { DesignFile } from "./types";

export type ZMove = "front" | "back" | "forward" | "backward";

export function reorderNodes(
  doc: DesignFile,
  selection: string[],
  where: ZMove
): DesignFile {
  const next: DesignFile = structuredClone(doc);
  const wanted = new Set(selection);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      const has = frame.nodes.some((n) => wanted.has(n.id));
      if (!has) continue;
      const selected = frame.nodes.filter((n) => wanted.has(n.id));
      const rest = frame.nodes.filter((n) => !wanted.has(n.id));
      if (where === "front") {
        frame.nodes = [...rest, ...selected];
      } else if (where === "back") {
        frame.nodes = [...selected, ...rest];
      } else if (where === "forward" || where === "backward") {
        const nodes = [...frame.nodes];
        const step = where === "forward" ? 1 : -1;
        // Move each selected node one slot, in an order that avoids
        // swapping selected nodes with each other.
        const order =
          where === "forward"
            ? nodes.map((_, i) => i).reverse()
            : nodes.map((_, i) => i);
        for (const i of order) {
          if (!wanted.has(nodes[i].id)) continue;
          const j = i + step;
          if (j < 0 || j >= nodes.length) continue;
          if (wanted.has(nodes[j].id)) continue;
          const tmp = nodes[i];
          nodes[i] = nodes[j];
          nodes[j] = tmp;
        }
        frame.nodes = nodes;
      }
    }
  }
  return next;
}
