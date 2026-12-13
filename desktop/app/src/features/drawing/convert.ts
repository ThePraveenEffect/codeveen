// Whiteboard document helpers — a board is one infinite canvas of
// shapes (stored in the engine's DesignFile shape for compatibility).
// Old drawings migrate forward on load: pages/frames/artboards are
// flattened onto the single infinite canvas, and the old demo starter
// shapes are stripped — a board opens blank, like Excalidraw/Miro.
import { createNode, newId } from "./engine/doc";
import type { DesignFile, DesignNode } from "./engine/types";

export function defaultDoc(name: string): DesignFile {
  return {
    id: newId("file"),
    name,
    pages: [
      {
        id: newId("page"),
        name: "Board",
        frames: [
          {
            // The infinite canvas: transparent = no page box, no clip.
            id: newId("frame"),
            name: "Canvas",
            x: 0,
            y: 0,
            width: 1600,
            height: 1000,
            background: "transparent",
            nodes: [],
          },
        ],
      },
    ],
  };
}

type LegacyShape = {
  id: string;
  kind: "pen" | "box" | "arrow" | "text";
  color: string;
  points?: { x: number; y: number }[];
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  text?: string;
};

/** Convert the old fixed-canvas format (1100x640 SVG shapes). */
export function legacyToDoc(name: string, shapes: LegacyShape[]): DesignFile {
  const doc = defaultDoc(name);
  const frame = doc.pages[0].frames[0];
  const nodes: DesignNode[] = [];
  for (const sh of shapes) {
    if (sh.kind === "box") {
      const n = createNode("rect", sh.x ?? 0, sh.y ?? 0, Math.max(1, sh.w ?? 1), Math.max(1, sh.h ?? 1), "Box");
      n.fill = "";
      n.stroke = sh.color;
      n.strokeWidth = 2.5;
      n.cornerRadius = 10;
      n.rough = true;
      nodes.push(n);
    } else if (sh.kind === "text") {
      const n = createNode("text", sh.x ?? 0, (sh.y ?? 0) - 20, 320, 32, "Text");
      n.text = sh.text ?? "";
      n.fill = sh.color;
      n.fontSize = 20;
      nodes.push(n);
    } else if (sh.kind === "arrow" && sh.points && sh.points.length === 2) {
      const [a, b] = sh.points;
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const n = createNode("arrow", x, y, Math.max(1, Math.abs(b.x - a.x)), Math.max(1, Math.abs(b.y - a.y)), "Arrow");
      n.points = [
        { x: a.x - x, y: a.y - y },
        { x: b.x - x, y: b.y - y },
      ];
      n.stroke = sh.color;
      n.strokeWidth = 2.5;
      n.rough = true;
      nodes.push(n);
    } else if (sh.kind === "pen" && sh.points && sh.points.length > 1) {
      const xs = sh.points.map((p) => p.x);
      const ys = sh.points.map((p) => p.y);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      const n = createNode("path", x, y, Math.max(1, Math.max(...xs) - x), Math.max(1, Math.max(...ys) - y), "Pen");
      n.points = sh.points.map((p) => ({ x: p.x - x, y: p.y - y }));
      n.fill = "";
      n.stroke = sh.color;
      n.strokeWidth = 2.5;
      nodes.push(n);
    }
  }
  frame.nodes = nodes;
  return doc;
}

/**
 * Flatten any saved doc onto one infinite canvas: every page/frame's
 * nodes keep their absolute position, artboard boxes disappear, and
 * the old demo starter content ("Draw it like you mean it" + the
 * Idea/Build shapes) is removed so boards open clean.
 */
export function normalizeDoc(doc: DesignFile): DesignFile {
  const out = defaultDoc(doc.name || "untitled");
  out.id = doc.id || out.id;
  const frame = out.pages[0].frames[0];
  const all: DesignNode[] = [];
  for (const page of doc.pages ?? []) {
    for (const f of page.frames ?? []) {
      for (const n of f.nodes ?? []) {
        const copy: DesignNode = structuredClone(n);
        copy.x += f.x || 0;
        copy.y += f.y || 0;
        all.push(copy);
      }
    }
  }
  const hasDemo = all.some(
    (n) => n.type === "text" && (n.text ?? "").trim() === "Draw it like you mean it"
  );
  frame.nodes = hasDemo
    ? all.filter((n) => !isDemoNode(n))
    : all;
  return out;
}

function isDemoNode(n: DesignNode): boolean {
  const text = (n.text ?? "").trim();
  if (n.type === "text") {
    return (
      text === "Draw it like you mean it" ||
      text === "Idea" ||
      text === "Build" ||
      text.startsWith("Infinite canvas — scroll to zoom") ||
      text.startsWith("Select a shape to move")
    );
  }
  // The demo's amber box, teal ellipse and arrow.
  return (
    (n.type === "rect" && n.name === "Box") ||
    (n.type === "ellipse" && n.name === "Ellipse") ||
    (n.type === "arrow" && n.name === "Arrow")
  );
}

/** Parse a saved drawing: DesignFile normalises, legacy converts. */
export function parseDrawing(name: string, raw: string): DesignFile {
  const parsed = JSON.parse(raw) as Partial<DesignFile> & { shapes?: LegacyShape[] };
  if (parsed && Array.isArray(parsed.pages) && parsed.pages.length > 0) {
    return normalizeDoc(parsed as DesignFile);
  }
  if (parsed && Array.isArray(parsed.shapes)) {
    return legacyToDoc(name, parsed.shapes);
  }
  return defaultDoc(name);
}

/** A new board is blank — no demo shapes. (Name kept for callers.) */
export function starterDoc(name: string): DesignFile {
  return defaultDoc(name);
}
