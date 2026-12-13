// SVG import — our own code, best-effort. Pure functions, no DOM:
// the SVG text is parsed with regular expressions so this also runs in
// Node tests. Handles rect, circle, ellipse, line, polyline, polygon
// and path (M/L/H/V/C/S/Q/T/A/Z, absolute + relative). Curves are
// flattened to polylines by sampling. transform="translate/scale" is
// honoured; anything else is ignored, not an error.

import type { DesignNode, Frame, Page, Point } from "./types";

// ---- SVG export (the inverse of parseSvgToNodes) ----
// Serialises a page (frames + nodes) to an SVG document. The shape
// geometry mirrors render.ts exactly (star/polygon points, heart
// beziers, triangle/diamond corners, arrow curves), so what the SVG
// shows is what the canvas shows. Gradient fills become
// <linearGradient> defs; shadows are NOT exported (canvas-only effect)
// and are skipped silently.

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function ptsToString(pts: Point[]): string {
  return pts.map((p) => `${round2(p.x)},${round2(p.y)}`).join(" ");
}

function starPoints(
  x: number,
  y: number,
  w: number,
  h: number,
  points: number
): Point[] {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const outer = Math.min(w, h) / 2;
  const inner = outer * 0.45;
  const out: Point[] = [];
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (Math.PI * i) / points - Math.PI / 2;
    out.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return out;
}

function polygonPoints(
  x: number,
  y: number,
  w: number,
  h: number,
  sides: number
): Point[] {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rx = w / 2;
  const ry = h / 2;
  const out: Point[] = [];
  for (let i = 0; i < sides; i++) {
    const a = (Math.PI * 2 * i) / sides - Math.PI / 2;
    out.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return out;
}

function heartPathD(x: number, y: number, w: number, h: number): string {
  const px = (fx: number) => round2(x + fx * w);
  const py = (fy: number) => round2(y + fy * h);
  return (
    `M ${px(0.5)} ${py(0.92)} ` +
    `C ${px(0.08)} ${py(0.62)}, ${px(0.04)} ${py(0.28)}, ${px(0.24)} ${py(0.14)} ` +
    `C ${px(0.38)} ${py(0.05)}, ${px(0.5)} ${py(0.2)}, ${px(0.5)} ${py(0.3)} ` +
    `C ${px(0.5)} ${py(0.2)}, ${px(0.62)} ${py(0.05)}, ${px(0.76)} ${py(0.14)} ` +
    `C ${px(0.96)} ${py(0.28)}, ${px(0.92)} ${py(0.62)}, ${px(0.5)} ${py(0.92)} Z`
  );
}

interface SvgDefs {
  gradients: string[];
  markers: string[];
}

function nodeFill(node: DesignNode, defs: SvgDefs, uid: string): string {
  if (node.fillType === "gradient" && node.gradient) {
    const id = `grad-${uid}`;
    const angle = node.gradient.angle ?? 0;
    const rad = ((angle - 90) * Math.PI) / 180;
    const x1 = round2(50 - Math.cos(rad) * 50);
    const y1 = round2(50 - Math.sin(rad) * 50);
    const x2 = round2(50 + Math.cos(rad) * 50);
    const y2 = round2(50 + Math.sin(rad) * 50);
    defs.gradients.push(
      `<linearGradient id="${id}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">` +
        `<stop offset="0%" stop-color="${escXml(node.gradient.from)}"/>` +
        `<stop offset="100%" stop-color="${escXml(node.gradient.to)}"/>` +
        `</linearGradient>`
    );
    return `url(#${id})`;
  }
  return node.fill ? escXml(node.fill) : "none";
}

function nodeStrokeAttrs(node: DesignNode): string {
  const parts: string[] = [];
  parts.push(`stroke="${node.stroke ? escXml(node.stroke) : "none"}"`);
  if (node.strokeWidth) {
    parts.push(`stroke-width="${round2(node.strokeWidth)}"`);
  }
  if (node.strokeDash && node.strokeDash.length > 0) {
    parts.push(`stroke-dasharray="${node.strokeDash.join(" ")}"`);
  }
  return parts.join(" ");
}

function nodeCommonAttrs(node: DesignNode, defs: SvgDefs, uid: string): string {
  const parts: string[] = [];
  parts.push(`fill="${nodeFill(node, defs, uid)}"`);
  parts.push(nodeStrokeAttrs(node));
  if (node.opacity !== undefined && node.opacity !== 1) {
    parts.push(`opacity="${round2(node.opacity)}"`);
  }
  const transforms: string[] = [];
  if (node.rotation) {
    const cx = round2(node.x + node.width / 2);
    const cy = round2(node.y + node.height / 2);
    transforms.push(`rotate(${round2(node.rotation)} ${cx} ${cy})`);
  }
  if ((node.flipX || node.flipY) && node.type !== "text") {
    const cx = round2(node.x + node.width / 2);
    const cy = round2(node.y + node.height / 2);
    transforms.push(
      `translate(${cx} ${cy}) scale(${node.flipX ? -1 : 1} ${node.flipY ? -1 : 1}) translate(${-cx} ${-cy})`
    );
  }
  if (transforms.length > 0) {
    parts.push(`transform="${transforms.join(" ")}"`);
  }
  return parts.join(" ");
}

/** Arrowhead markers, defined once per document (context-stroke so each
 *  arrow's head takes its own line colour). */
function arrowMarkersDef(): string {
  const open = `<marker id="head-open" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M 9 1 L 1 5 L 9 9" fill="none" stroke="context-stroke" stroke-width="1.6"/></marker>`;
  const tri = `<marker id="head-triangle" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke"/></marker>`;
  const dia = `<marker id="head-diamond" markerWidth="10" markerHeight="10" refX="5" refY="5" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M 5 0 L 10 5 L 5 10 L 0 5 z" fill="context-stroke"/></marker>`;
  const dot = `<marker id="head-dot" markerWidth="10" markerHeight="10" refX="5" refY="5" orient="auto-start-reverse" markerUnits="strokeWidth"><circle cx="5" cy="5" r="4" fill="context-stroke"/></marker>`;
  return tri + open + dia + dot;
}

function headMarkerAttrs(node: DesignNode): string {
  const parts: string[] = [];
  if (node.headStart && node.headStart !== "none") {
    parts.push(`marker-start="url(#head-${node.headStart})"`);
  }
  if (node.headEnd && node.headEnd !== "none") {
    parts.push(`marker-end="url(#head-${node.headEnd})"`);
  }
  return parts.join(" ");
}


function isLightHexSvg(hex: string): boolean {
  const m = /^#([0-9a-f]{6})$/i.exec((hex || "").trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 > 0.62;
}

/** Text inside a shape, exported as centred tspans. */
function shapeLabelSvg(node: DesignNode): string {
  const text = (node.text ?? "").trim();
  if (!text) return "";
  const fontSize = node.fontSize ?? 20;
  const factor =
    node.type === "rect" ? 0.88 : node.type === "ellipse" ? 0.68 : node.type === "diamond" ? 0.52 : 0.46;
  const innerW = Math.max(24, node.width * factor - 6);
  const maxChars = Math.max(4, Math.floor(innerW / (fontSize * 0.52)));
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    let cur = "";
    for (const word of raw.split(/\s+/).filter(Boolean)) {
      const cand = cur ? cur + " " + word : word;
      if (cand.length <= maxChars || !cur) cur = cand;
      else { lines.push(cur); cur = word; }
    }
    lines.push(cur);
  }
  const lh = fontSize * (node.lineHeight ?? 1.25);
  const cx = node.x + node.width / 2;
  let cy = node.y + node.height / 2;
  if (node.type === "triangle") cy += node.height * 0.14;
  const firstY = cy - ((lines.length - 1) * lh) / 2 + fontSize * 0.35;
  const fill = node.labelColor || (isLightHexSvg(node.fill) ? "#1A1205" : "#F4F4F7");
  const family = escXml(node.fontFamily ?? '"Segoe Print","Bradley Hand","Comic Sans MS",cursive');
  const tspans = lines
    .map((line, i) => `<tspan x="${round2(cx)}" dy="${i === 0 ? 0 : round2(lh)}">${escXml(line)}</tspan>`)
    .join("");
  return `<text x="${round2(cx)}" y="${round2(firstY)}" font-family="${family}" font-size="${round2(fontSize)}" font-weight="600" text-anchor="middle" fill="${escXml(fill)}">${tspans}</text>`;
}

function nodeToSvg(node: DesignNode, defs: SvgDefs, uid: string): string {
  const common = nodeCommonAttrs(node, defs, uid);
  const { x, y, width: w, height: h } = node;
  switch (node.type) {
    case "rect": {
      const rx = node.cornerRadius ? ` rx="${round2(node.cornerRadius)}"` : "";
      return `<rect x="${round2(x)}" y="${round2(y)}" width="${round2(w)}" height="${round2(h)}"${rx} ${common}/>` + shapeLabelSvg(node);
    }
    case "ellipse": {
      return `<ellipse cx="${round2(x + w / 2)}" cy="${round2(y + h / 2)}" rx="${round2(w / 2)}" ry="${round2(h / 2)}" ${common}/>` + shapeLabelSvg(node);
    }
    case "triangle": {
      const pts = ptsToString([
        { x: x + w / 2, y },
        { x: x + w, y: y + h },
        { x, y: y + h },
      ]);
      return `<polygon points="${pts}" ${common}/>` + shapeLabelSvg(node);
    }
    case "diamond": {
      const pts = ptsToString([
        { x: x + w / 2, y },
        { x: x + w, y: y + h / 2 },
        { x: x + w / 2, y: y + h },
        { x, y: y + h / 2 },
      ]);
      return `<polygon points="${pts}" ${common}/>` + shapeLabelSvg(node);
    }
    case "star": {
      const pts = ptsToString(starPoints(x, y, w, h, node.sides ?? 5));
      return `<polygon points="${pts}" ${common}/>`;
    }
    case "polygon": {
      const pts = ptsToString(polygonPoints(x, y, w, h, node.sides ?? 6));
      return `<polygon points="${pts}" ${common}/>`;
    }
    case "heart": {
      return `<path d="${heartPathD(x, y, w, h)}" ${common}/>`;
    }
    case "text": {
      const fontSize = node.fontSize ?? 24;
      const family = escXml(node.fontFamily ?? "Inter, system-ui, sans-serif");
      const anchor =
        node.textAlign === "center"
          ? "middle"
          : node.textAlign === "right"
            ? "end"
            : "start";
      const tx =
        node.textAlign === "center"
          ? x + w / 2
          : node.textAlign === "right"
            ? x + w
            : x;
      const weight = node.fontWeight && node.fontWeight !== 400 ? ` font-weight="${node.fontWeight}"` : "";
      const style = node.fontStyle === "italic" ? ` font-style="italic"` : "";
      const lines = (node.text ?? "").split("\n");
      const lh = fontSize * (node.lineHeight ?? 1.25);
      const tspans = lines
        .map(
          (line, i) =>
            `<tspan x="${round2(tx)}" dy="${i === 0 ? 0 : round2(lh)}">${escXml(line)}</tspan>`
        )
        .join("");
      // First line sits on the text baseline (fontSize below the top).
      return `<text x="${round2(tx)}" y="${round2(y + fontSize)}" font-family="${family}" font-size="${round2(fontSize)}" text-anchor="${anchor}"${weight}${style} ${common}>${tspans}</text>`;
    }
    case "image": {
      if (!node.src) return "";
      return `<image x="${round2(x)}" y="${round2(y)}" width="${round2(w)}" height="${round2(h)}" href="${escXml(node.src)}" preserveAspectRatio="none" ${common}/>`;
    }
    case "line": {
      const p = node.points ?? [
        { x: 0, y: 0 },
        { x: w, y: 0 },
      ];
      const a = p[0];
      const b = p[p.length - 1];
      const markers = headMarkerAttrs(node);
      return `<line x1="${round2(x + a.x)}" y1="${round2(y + a.y)}" x2="${round2(x + b.x)}" y2="${round2(y + b.y)}" ${common} ${markers}/>`;
    }
    case "arrow": {
      const p = node.points ?? [
        { x: 0, y: h / 2 },
        { x: w, y: h / 2 },
      ];
      const markers = headMarkerAttrs(node);
      if (node.arrowKind === "curved" && p.length >= 3) {
        const d =
          `M ${round2(x + p[0].x)} ${round2(y + p[0].y)} ` +
          `Q ${round2(x + p[1].x)} ${round2(y + p[1].y)}, ${round2(x + p[2].x)} ${round2(y + p[2].y)}`;
        return `<path d="${d}" fill="none" ${nodeStrokeAttrs(node)} ${markers}/>`;
      }
      const d =
        `M ${round2(x + p[0].x)} ${round2(y + p[0].y)} ` +
        p
          .slice(1)
          .map((pt) => `L ${round2(x + pt.x)} ${round2(y + pt.y)}`)
          .join(" ");
      return `<path d="${d}" fill="none" ${nodeStrokeAttrs(node)} ${markers}/>`;
    }
    case "path": {
      const p = node.points ?? [];
      if (p.length < 2) return "";
      const d =
        `M ${round2(x + p[0].x)} ${round2(y + p[0].y)} ` +
        p
          .slice(1)
          .map((pt) => `L ${round2(x + pt.x)} ${round2(y + pt.y)}`)
          .join(" ") +
        (node.closed ? " Z" : "");
      return `<path d="${d}" ${common}/>`;
    }
    default:
      return "";
  }
}

/**
 * Serialise a page to a standalone SVG document. Frames become white
 * rects (their background) with their nodes grouped inside, translated
 * to the frame's page position. The viewBox is the union of the frames.
 */
export function pageToSvg(page: Page): string {
  const defs: SvgDefs = { gradients: [], markers: [] };
  let uid = 0;
  const frameSvg = (frame: Frame): string => {
    const nodes = frame.nodes
      .filter((n) => !n.hidden)
      .map((n) => nodeToSvg(n, defs, `${uid++}`))
      .filter(Boolean)
      .join("\n    ");
    const infinite = true; // whiteboard: no artboard boxes in exports
    return (
      `  <g transform="translate(${round2(frame.x)} ${round2(frame.y)})">\n` +
      (infinite
        ? ""
        : `    <rect x="0" y="0" width="${round2(frame.width)}" height="${round2(frame.height)}" fill="${escXml(frame.background)}"/>\n`) +
      (nodes ? `    ${nodes}\n` : "") +
      `  </g>`
    );
  };
  const frames = page.frames.map(frameSvg).join("\n");
  // ViewBox: real frames contribute their box; infinite canvases
  // contribute their nodes' bounds (plus padding).
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasInfinite = false;
  for (const f of page.frames) {
    if (true) { // whiteboard: bounds come from nodes
      hasInfinite = true;
      for (const n of f.nodes) {
        if (n.hidden) continue;
        minX = Math.min(minX, f.x + n.x);
        minY = Math.min(minY, f.y + n.y);
        maxX = Math.max(maxX, f.x + n.x + n.width);
        maxY = Math.max(maxY, f.y + n.y + n.height);
      }
    } else {
      minX = Math.min(minX, f.x);
      minY = Math.min(minY, f.y);
      maxX = Math.max(maxX, f.x + f.width);
      maxY = Math.max(maxY, f.y + f.height);
    }
  }
  if (hasInfinite && Number.isFinite(minX)) {
    minX -= 40;
    minY -= 40;
    maxX += 40;
    maxY += 40;
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }
  const vbW = round2(maxX - minX);
  const vbH = round2(maxY - minY);
  const defsBlock =
    `  <defs>\n    ${arrowMarkersDef()}${defs.gradients.length > 0 ? "\n    " + defs.gradients.join("\n    ") : ""}\n  </defs>\n`;
  // Infinite canvases export on the app's dark background so light
  // strokes stay visible outside the app.
  const bgRect = hasInfinite
    ? `  <rect x="${round2(minX)}" y="${round2(minY)}" width="${vbW}" height="${vbH}" fill="#0F1115"/>\n`
    : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${vbW}" height="${vbH}" viewBox="${round2(minX)} ${round2(minY)} ${vbW} ${vbH}">\n` +
    defsBlock +
    bgRect +
    frames +
    `\n</svg>`
  );
}

export interface ParsedSvg {
  nodes: DesignNode[];
  width: number;
  height: number;
}

let counter = 0;
function svgId(type: string): string {
  counter += 1;
  return `svg-${type}-${counter}`;
}

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i")) ||
    tag.match(new RegExp(`${name}\\s*=\\s*'([^']*)'`, "i"));
  return m ? m[1] : null;
}

function num(v: string | null, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

function colour(v: string | null): string {
  if (!v || v === "none" || v === "transparent") return "";
  return v;
}

/** Parse a transform="translate(x y) scale(s)" into a point transform. */
function parseTransform(tag: string): (p: Point) => Point {
  const t = attr(tag, "transform");
  if (!t) return (p) => p;
  let tx = 0;
  let ty = 0;
  let s = 1;
  const tr = t.match(/translate\(\s*([-\d.]+)[,\s]+([-\d.]+)\s*\)/);
  if (tr) {
    tx = parseFloat(tr[1]);
    ty = parseFloat(tr[2]);
  } else {
    const tr1 = t.match(/translate\(\s*([-\d.]+)\s*\)/);
    if (tr1) tx = parseFloat(tr1[1]);
  }
  const sc = t.match(/scale\(\s*([-\d.]+)\s*\)/);
  if (sc) s = parseFloat(sc[1]);
  return (p) => ({ x: p.x * s + tx, y: p.y * s + ty });
}

function baseNode(
  tag: string,
  type: DesignNode["type"],
  x: number,
  y: number,
  w: number,
  h: number
): DesignNode {
  const fill = colour(attr(tag, "fill"));
  const stroke = colour(attr(tag, "stroke"));
  return {
    id: svgId(type),
    type,
    name: type === "rect" ? "SVG rect" : type === "path" ? "SVG path" : `SVG ${type}`,
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(w)),
    height: Math.max(1, Math.round(h)),
    rotation: 0,
    fill: fill || "#0D9488",
    stroke,
    strokeWidth: num(attr(tag, "stroke-width"), stroke ? 2 : 0),
    cornerRadius: 0,
    opacity: 1,
  };
}

/** Tokenise a path `d` attribute into [command, numbers...] steps. */
function tokenisePath(d: string): { cmd: string; args: number[] }[] {
  const out: { cmd: string; args: number[] }[] = [];
  const re = /([MLHVCSQTAZmlhvcsqtaz])|(-?\d*\.?\d+(?:e[-+]?\d+)?)/g;
  let cmd = "";
  let args: number[] = [];
  let m: RegExpExecArray | null;
  const flush = () => {
    if (cmd) out.push({ cmd, args });
    args = [];
  };
  while ((m = re.exec(d)) !== null) {
    if (m[1]) {
      flush();
      cmd = m[1];
    } else if (m[2] !== undefined && cmd) {
      args.push(parseFloat(m[2]));
      // Implicit lineto after moveto, and repeated commands: split by arity.
      const arity: Record<string, number> = {
        M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7,
      };
      const a = arity[cmd.toUpperCase()] ?? 0;
      if (a > 0 && args.length === a) {
        out.push({ cmd, args });
        args = [];
        if (cmd === "M") cmd = "L";
        else if (cmd === "m") cmd = "l";
      }
    }
  }
  flush();
  return out.filter((s) => s.args.length > 0 || s.cmd.toUpperCase() === "Z");
}

function cubic(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x:
      u * u * u * p0.x +
      3 * u * u * t * p1.x +
      3 * u * t * t * p2.x +
      t * t * t * p3.x,
    y:
      u * u * u * p0.y +
      3 * u * u * t * p1.y +
      3 * u * t * t * p2.y +
      t * t * t * p3.y,
  };
}

function quad(p0: Point, p1: Point, p2: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  };
}

/** Flatten a path `d` into polyline points + whether it was closed. */
export function flattenPath(d: string): { points: Point[]; closed: boolean } {
  const steps = tokenisePath(d);
  const points: Point[] = [];
  let cur: Point = { x: 0, y: 0 };
  let start: Point = { x: 0, y: 0 };
  let closed = false;
  const push = (p: Point) => {
    const last = points[points.length - 1];
    if (!last || Math.hypot(last.x - p.x, last.y - p.y) > 0.01) {
      points.push({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 });
    }
  };
  for (const { cmd, args } of steps) {
    const rel = cmd === cmd.toLowerCase();
    const c = cmd.toUpperCase();
    const at = (i: number, j: number): Point => ({
      x: (rel ? cur.x : 0) + args[i],
      y: (rel ? cur.y : 0) + args[j],
    });
    if (c === "M") {
      cur = at(0, 1);
      start = cur;
      push(cur);
    } else if (c === "L") {
      cur = at(0, 1);
      push(cur);
    } else if (c === "H") {
      cur = { x: (rel ? cur.x : 0) + args[0], y: cur.y };
      push(cur);
    } else if (c === "V") {
      cur = { x: cur.x, y: (rel ? cur.y : 0) + args[0] };
      push(cur);
    } else if (c === "C") {
      const p1 = at(0, 1);
      const p2 = at(2, 3);
      const p3 = at(4, 5);
      for (let i = 1; i <= 10; i++) push(cubic(cur, p1, p2, p3, i / 10));
      cur = p3;
    } else if (c === "S") {
      // Smooth cubic: reflect the previous control point (approximate:
      // reuse the current point as the first control point).
      const p2 = at(0, 1);
      const p3 = at(2, 3);
      for (let i = 1; i <= 10; i++) push(cubic(cur, cur, p2, p3, i / 10));
      cur = p3;
    } else if (c === "Q") {
      const p1 = at(0, 1);
      const p2 = at(2, 3);
      for (let i = 1; i <= 8; i++) push(quad(cur, p1, p2, i / 8));
      cur = p2;
    } else if (c === "T") {
      const p1 = at(0, 1);
      for (let i = 1; i <= 8; i++) push(quad(cur, cur, p1, i / 8));
      cur = p1;
    } else if (c === "A") {
      // Arc: best-effort — straight line to the endpoint.
      cur = at(5, 6);
      push(cur);
    } else if (c === "Z") {
      closed = true;
      cur = start;
    }
  }
  return { points, closed };
}

/** Parse an SVG document into editable nodes (raw SVG coordinates). */
export function parseSvgToNodes(svg: string): ParsedSvg {
  const nodes: DesignNode[] = [];
  let width = 0;
  let height = 0;
  const vb = svg.match(/viewBox\s*=\s*"([^"]*)"/i);
  if (vb) {
    const parts = vb[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4) {
      width = parts[2];
      height = parts[3];
    }
  }
  if (!width) width = num(attr(svg, "width"), 400);
  if (!height) height = num(attr(svg, "height"), 400);

  const tagRe = /<(rect|circle|ellipse|line|polyline|polygon|path)\b[^>]*\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(svg)) !== null) {
    const tag = m[0];
    const kind = m[1].toLowerCase();
    const tf = parseTransform(tag);
    if (kind === "rect") {
      const p = tf({ x: num(attr(tag, "x")), y: num(attr(tag, "y")) });
      const node = baseNode(
        tag, "rect", p.x, p.y,
        num(attr(tag, "width")), num(attr(tag, "height"))
      );
      node.cornerRadius = num(attr(tag, "rx"));
      nodes.push(node);
    } else if (kind === "circle" || kind === "ellipse") {
      const cx = num(attr(tag, "cx"));
      const cy = num(attr(tag, "cy"));
      const rx = kind === "circle" ? num(attr(tag, "r")) : num(attr(tag, "rx"));
      const ry = kind === "circle" ? num(attr(tag, "r")) : num(attr(tag, "ry"));
      const p = tf({ x: cx - rx, y: cy - ry });
      nodes.push(baseNode(tag, "ellipse", p.x, p.y, rx * 2, ry * 2));
    } else if (kind === "line") {
      const a = tf({ x: num(attr(tag, "x1")), y: num(attr(tag, "y1")) });
      const b = tf({ x: num(attr(tag, "x2")), y: num(attr(tag, "y2")) });
      const node = baseNode(
        tag, "line",
        Math.min(a.x, b.x), Math.min(a.y, b.y),
        Math.abs(b.x - a.x) || 1, Math.abs(b.y - a.y) || 1
      );
      node.fill = "";
      node.points = [
        { x: a.x - node.x, y: a.y - node.y },
        { x: b.x - node.x, y: b.y - node.y },
      ];
      nodes.push(node);
    } else if (kind === "polyline" || kind === "polygon") {
      const raw = attr(tag, "points") ?? "";
      const nums = raw.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
      const pts: Point[] = [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        pts.push(tf({ x: nums[i], y: nums[i + 1] }));
      }
      if (pts.length < 2) continue;
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      const x0 = Math.min(...xs);
      const y0 = Math.min(...ys);
      const node = baseNode(
        tag, "path", x0, y0,
        Math.max(...xs) - x0 || 1, Math.max(...ys) - y0 || 1
      );
      node.points = pts.map((p) => ({ x: p.x - x0, y: p.y - y0 }));
      node.closed = kind === "polygon";
      nodes.push(node);
    } else if (kind === "path") {
      const d = attr(tag, "d");
      if (!d) continue;
      const { points, closed } = flattenPath(d);
      if (points.length < 2) continue;
      const moved = points.map(tf);
      const xs = moved.map((p) => p.x);
      const ys = moved.map((p) => p.y);
      const x0 = Math.min(...xs);
      const y0 = Math.min(...ys);
      const node = baseNode(
        tag, "path", x0, y0,
        Math.max(...xs) - x0 || 1, Math.max(...ys) - y0 || 1
      );
      node.points = moved.map((p) => ({ x: p.x - x0, y: p.y - y0 }));
      node.closed = closed;
      nodes.push(node);
    }
  }
  return { nodes, width, height };
}
