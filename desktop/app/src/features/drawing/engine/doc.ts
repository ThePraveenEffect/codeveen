// Document helpers — pure functions for finding, updating, deleting,
// duplicating and inserting nodes. All operations clone the document
// (the editor treats the doc as immutable; history stores snapshots).

import type {
  Bounds,
  DesignFile,
  DesignNode,
  Frame,
  NodeType,
  Page,
  Point,
} from "./types";

export function newId(prefix: string): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return prefix + "-" + crypto.randomUUID().slice(0, 8);
  }
  return prefix + "-" + Math.random().toString(36).slice(2, 10);
}

export interface NodeLocation {
  pageId: string;
  frame: Frame;
  node: DesignNode;
  index: number;
}

export function findNode(
  doc: DesignFile,
  nodeId: string
): NodeLocation | null {
  for (const page of doc.pages) {
    for (const frame of page.frames) {
      for (let i = 0; i < frame.nodes.length; i++) {
        if (frame.nodes[i].id === nodeId) {
          return { pageId: page.id, frame, node: frame.nodes[i], index: i };
        }
      }
    }
  }
  return null;
}

export function findFrame(
  doc: DesignFile,
  frameId: string
): Frame | null {
  for (const page of doc.pages) {
    for (const frame of page.frames) {
      if (frame.id === frameId) return frame;
    }
  }
  return null;
}

export function allNodes(doc: DesignFile): { frameId: string; node: DesignNode }[] {
  const out: { frameId: string; node: DesignNode }[] = [];
  for (const page of doc.pages) {
    for (const frame of page.frames) {
      for (const node of frame.nodes) out.push({ frameId: frame.id, node });
    }
  }
  return out;
}

/** Apply a patch to every node whose id is in `ids`. */
export function updateNodes(
  doc: DesignFile,
  ids: string[],
  patch: Partial<DesignNode> | ((n: DesignNode) => Partial<DesignNode>)
): DesignFile {
  const next: DesignFile = structuredClone(doc);
  const wanted = new Set(ids);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (let i = 0; i < frame.nodes.length; i++) {
        const node = frame.nodes[i];
        if (!wanted.has(node.id)) continue;
        const p = typeof patch === "function" ? patch(node) : patch;
        frame.nodes[i] = { ...node, ...p };
      }
    }
  }
  return next;
}

/** Remove every node whose id is in `ids`. */
export function deleteNodes(doc: DesignFile, ids: string[]): DesignFile {
  const next: DesignFile = structuredClone(doc);
  const wanted = new Set(ids);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      frame.nodes = frame.nodes.filter((n) => !wanted.has(n.id));
    }
  }
  return next;
}

/** Insert a node into a frame (appended at the end = on top). */
export function insertNode(
  doc: DesignFile,
  frameId: string,
  node: DesignNode
): DesignFile {
  const next: DesignFile = structuredClone(doc);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      if (frame.id === frameId) {
        frame.nodes.push(node);
        return next;
      }
    }
  }
  return next;
}

/**
 * Duplicate nodes: clones with fresh ids, offset by (+16, +16).
 * Members of a group get a fresh group id so the copy is its own group.
 * Returns the new doc and the new ids (in the same order as `ids`).
 */
export function duplicateNodes(
  doc: DesignFile,
  ids: string[]
): { doc: DesignFile; newIds: string[] } {
  const next: DesignFile = structuredClone(doc);
  const wanted = new Set(ids);
  const idMap = new Map<string, string>();
  const groupRemap = new Map<string, string>();
  for (const page of next.pages) {
    for (const frame of page.frames) {
      const copies: DesignNode[] = [];
      for (const node of frame.nodes) {
        if (!wanted.has(node.id)) continue;
        const copy: DesignNode = structuredClone(node);
        copy.id = newId(node.type);
        copy.x += 16;
        copy.y += 16;
        if (copy.groupId) {
          if (!groupRemap.has(copy.groupId)) {
            groupRemap.set(copy.groupId, "group-" + copy.id.slice(-8));
          }
          copy.groupId = groupRemap.get(copy.groupId);
        }
        idMap.set(node.id, copy.id);
        copies.push(copy);
      }
      frame.nodes.push(...copies);
    }
  }
  // New ids in the same order as the input ids.
  const newIds = ids.map((id) => idMap.get(id)).filter((x): x is string => !!x);
  return { doc: next, newIds };
}

/** Plain label for a node type, e.g. "Rectangle". */
export function typeLabel(type: NodeType): string {
  switch (type) {
    case "rect":
      return "Rectangle";
    case "ellipse":
      return "Ellipse";
    case "text":
      return "Text";
    case "line":
      return "Line";
    case "arrow":
      return "Arrow";
    case "path":
      return "Path";
    case "star":
      return "Star";
    case "polygon":
      return "Polygon";
    case "triangle":
      return "Triangle";
    case "diamond":
      return "Diamond";
    case "heart":
      return "Heart";
    case "image":
      return "Image";
    default:
      return type;
  }
}

/** The name the user sees for a node: its stored name, or its type label. */
export function displayNodeName(node: DesignNode): string {
  return node.name ?? typeLabel(node.type);
}

/** Default display name for a node, e.g. "Rectangle 3". */
export function defaultNodeName(
  doc: DesignFile,
  type: NodeType
): string {
  const label = typeLabel(type);
  const count = allNodes(doc).filter((n) => n.node.type === type).length;
  return `${label} ${count + 1}`;
}

/** Create a node with sensible v1 defaults. */
export function createNode(
  type: NodeType,
  x: number,
  y: number,
  width: number,
  height: number,
  name: string
): DesignNode {
  const node: DesignNode = {
    id: newId(type),
    type,
    name,
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    rotation: 0,
    fill: type === "text" ? "#0F172A" : "#0D9488",
    stroke: "",
    strokeWidth: 0,
    cornerRadius: type === "rect" ? 0 : 0,
    opacity: 1,
  };
  if (type === "text") {
    node.text = "Type something";
    node.fontSize = 24;
    node.fontFamily = "Inter, system-ui, sans-serif";
    node.lineHeight = 1.25;
  }
  if (type === "line" || type === "arrow") {
    node.fill = "";
    node.stroke = "#0F172A";
    node.strokeWidth = 2;
    // Default: a horizontal line across the box.
    node.points = [
      { x: 0, y: 0 },
      { x: node.width, y: 0 },
    ];
    if (type === "arrow") {
      node.arrowKind = "straight";
      node.headEnd = "triangle";
    }
  }
  if (type === "star") node.sides = 5;
  if (type === "polygon") node.sides = 6;
  if (type === "path") node.points = [];
  if (type === "image") {
    node.fill = "";
    node.src = "";
  }
  return node;
}

/** Normalise a drag box: top-left origin, positive width/height. */
export function normaliseBox(
  a: Point,
  b: Point
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

/**
 * Delete a frame and everything in it. Returns a new document.
 * (Undo restores the frame and its contents — the caller pushes history.)
 */
export function deleteFrame(doc: DesignFile, frameId: string): DesignFile {
  const next = structuredClone(doc);
  for (const page of next.pages) {
    const idx = page.frames.findIndex((f) => f.id === frameId);
    if (idx >= 0) {
      page.frames.splice(idx, 1);
      break;
    }
  }
  return next;
}

/** A fresh page with one default phone-sized frame (same as page 1). */
export function createPage(name: string): Page {
  return {
    id: newId("page"),
    name,
    frames: [
      {
        id: newId("frame"),
        name: "Phone",
        x: 100,
        y: 60,
        width: 390,
        height: 844,
        background: "#FFFFFF",
        nodes: [],
      },
    ],
  };
}

/** Add a new page after the given page. Returns the new doc + page id. */
export function addPage(
  doc: DesignFile,
  afterPageId: string
): { doc: DesignFile; pageId: string } {
  const next = structuredClone(doc);
  const name = `Page ${next.pages.length + 1}`;
  const page = createPage(name);
  const idx = next.pages.findIndex((p) => p.id === afterPageId);
  next.pages.splice(idx >= 0 ? idx + 1 : next.pages.length, 0, page);
  return { doc: next, pageId: page.id };
}

/**
 * Delete a page and everything on it (its frames and nodes). Returns a
 * new document. The caller guards the last page — a file always keeps at
 * least one page. Because this returns a new document like every other
 * edit, it goes through the normal history path and Ctrl+Z restores it.
 */
export function deletePage(doc: DesignFile, pageId: string): DesignFile {
  const next = structuredClone(doc);
  next.pages = next.pages.filter((p) => p.id !== pageId);
  return next;
}

/**
 * Move a frame by a delta — its contents move with it, because nodes
 * are stored relative to the frame. Returns a new document.
 */
export function moveFrame(
  doc: DesignFile,
  frameId: string,
  delta: Point
): DesignFile {
  const next = structuredClone(doc);
  for (const page of next.pages) {
    const frame = page.frames.find((f) => f.id === frameId);
    if (frame) {
      frame.x += delta.x;
      frame.y += delta.y;
      break;
    }
  }
  return next;
}

/**
 * Resize a frame (contents keep their positions/sizes and are clipped
 * by the new bounds — the Figma default). Returns a new document.
 */
export function resizeFrame(
  doc: DesignFile,
  frameId: string,
  bounds: Bounds
): DesignFile {
  const next = structuredClone(doc);
  for (const page of next.pages) {
    const frame = page.frames.find((f) => f.id === frameId);
    if (frame) {
      frame.x = bounds.x;
      frame.y = bounds.y;
      frame.width = Math.max(40, bounds.width);
      frame.height = Math.max(40, bounds.height);
      break;
    }
  }
  return next;
}

/**
 * Convert an arrow node between kinds, rebuilding its local points from
 * the current box. The box is kept — only the path through it changes.
 */
export function applyArrowKind(
  node: DesignNode,
  kind: "straight" | "double" | "curved" | "elbow"
): DesignNode {
  const w = node.width;
  const h = node.height;
  const out: DesignNode = { ...node, arrowKind: kind };
  if (kind === "straight") {
    out.points = [
      { x: 0, y: h / 2 },
      { x: w, y: h / 2 },
    ];
    out.headStart = "none";
    if (out.headEnd === "none" || !out.headEnd) out.headEnd = "triangle";
  } else if (kind === "double") {
    out.points = [
      { x: 0, y: h / 2 },
      { x: w, y: h / 2 },
    ];
    out.headStart = "triangle";
    out.headEnd = "triangle";
  } else if (kind === "curved") {
    out.points = [
      { x: 0, y: h * 0.85 },
      { x: w / 2, y: -h * 0.15 },
      { x: w, y: h * 0.5 },
    ];
    out.headStart = "none";
    if (out.headEnd === "none" || !out.headEnd) out.headEnd = "triangle";
  } else {
    out.points = [
      { x: 0, y: h * 0.85 },
      { x: w * 0.55, y: h * 0.85 },
      { x: w * 0.55, y: 0 },
    ];
    out.headStart = "none";
    if (out.headEnd === "none" || !out.headEnd) out.headEnd = "triangle";
  }
  return out;
}
