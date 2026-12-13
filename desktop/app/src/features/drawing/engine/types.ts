// Document model — SelfSeed LLD: File -> Pages -> Frames -> Nodes.
// Node coordinates are relative to their frame. The frame sits on the page.
// Canvas v1: more node types, groups (flat list + groupId), locked nodes,
// gradient fills, shadows, dashed strokes, wrapping text, path points.

export interface Point {
  x: number;
  y: number;
  /** Pen width factor (1 = node strokeWidth). Set on freehand strokes
   *  from pointer speed — slow = wider, like a real pen. */
  w?: number;
}

/** An axis-aligned box on the page canvas. */
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type NodeType =
  | "rect"
  | "ellipse"
  | "text"
  | "image"
  | "line"
  | "arrow"
  | "path"
  | "star"
  | "polygon"
  | "triangle"
  | "diamond"
  | "heart";

/** Arrowhead style, for the start/end of a line or arrow. */
export type ArrowHead = "none" | "triangle" | "open" | "diamond" | "dot";

/** Arrow shape, for arrow nodes. */
export type ArrowKind = "straight" | "double" | "curved" | "elbow";

export interface Gradient {
  from: string;
  to: string;
  /** Degrees: 0 = left to right, 90 = top to bottom. */
  angle: number;
}

export interface Shadow {
  color: string;
  blur: number;
  offsetX: number;
  offsetY: number;
}

export interface DesignNode {
  id: string;
  type: NodeType;
  /** Display name shown in the Layers panel. */
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Rotation in degrees, about the node centre. */
  rotation: number;
  /** Flip about the node centre (Excalidraw flip). Point-based
   *  nodes (line/arrow/path) bake flips into `points` instead;
   *  bbox-shaped nodes (triangle/star/image/…) use these flags,
   *  applied as a centre-mirror transform at render/export. */
  flipX?: boolean;
  flipY?: boolean;
  /** Solid fill colour. Ignored when fillType is "gradient". */
  fill: string;
  /** "solid" (default) or "gradient" (uses gradient). */
  fillType?: "solid" | "gradient";
  gradient?: Gradient;
  stroke: string;
  strokeWidth: number;
  /** Dash pattern, e.g. [6, 4]. Empty/undefined = solid stroke. */
  strokeDash?: number[];
  shadow?: Shadow | null;
  cornerRadius: number;
  /** 0..1 */
  opacity: number;
  /** Locked nodes cannot be moved, resized or clicked on the canvas. */
  locked?: boolean;
  /** Hidden nodes are not drawn and cannot be clicked. */
  hidden?: boolean;
  /** Nodes sharing a groupId move/select together. */
  groupId?: string;
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  /** Line-height multiplier for wrapped text (default 1.25). */
  lineHeight?: number;
  /** Text alignment (default "left"). */
  textAlign?: "left" | "center" | "right";
  /** Font weight for text (default 400). */
  fontWeight?: number;
  /** Font style for text (default "normal"). */
  fontStyle?: "normal" | "italic";
  /** Image nodes: the picture, as a data URL (saved with the doc). */
  src?: string;
  /** Arrow nodes: the shape (default "straight"). */
  arrowKind?: ArrowKind;
  /** Arrowhead at the start of a line/arrow (default "none"). */
  headStart?: ArrowHead;
  /** Arrowhead at the end of a line/arrow (default "triangle" for arrows). */
  headEnd?: ArrowHead;
  /**
   * Local points (relative to the node's x/y).
   * - path: the anchor points of the curve.
   * - line / arrow: [start, end].
   */
  points?: Point[];
  /** Polygon sides / star points (default 5 for star, 6 for polygon). */
  sides?: number;
  /** Path nodes: close the shape back to the first point. */
  closed?: boolean;
  /** Whiteboard: text drawn inside a shape (rect/ellipse/diamond/
   *  triangle/sticky). Uses `text`; colour from `labelColor`. */
  labelColor?: string;
  /** Arrow/line bound to this shape id at the start end. */
  startBinding?: string;
  /** Arrow/line bound to this shape id at the end end. */
  endBinding?: string;
  /** Hand-drawn (sketch) stroke rendering. Default true for shapes. */
  rough?: boolean;
  /** Fill rendering: solid colour, or hand-hatched lines. */
  fillStyle?: "solid" | "hachure" | "cross";
  /** Code Draw link: connects a diagram shape to a real workspace file or thread. */
  link?: { kind: "file" | "thread"; target: string; label: string };
}

export interface Frame {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  background: string;
  nodes: DesignNode[];
}

export interface Page {
  id: string;
  name: string;
  frames: Frame[];
}

/**
 * A design token set (Phase 2): named colours, text sizes/weights,
 * spacing and corner radii. The file stores overrides; anything missing
 * falls back to the built-in defaults in lib/designSystem.ts.
 */
export interface DesignTokens {
  colors: Record<string, string>;
  fontSizes: Record<string, number>;
  fontWeights: Record<string, number>;
  spacing: Record<string, number>;
  radii: Record<string, number>;
}

/**
 * One node inside a component definition, relative to the component
 * origin (top-left). Same shape as a create_node spec, minus the id.
 */
export interface ComponentNodeSpec {
  type: NodeType;
  x: number;
  y: number;
  width: number;
  height: number;
  name?: string;
  fill?: string;
  fillType?: "solid" | "gradient";
  gradient?: Gradient;
  stroke?: string;
  strokeWidth?: number;
  strokeDash?: number[];
  shadow?: Shadow | null;
  cornerRadius?: number;
  opacity?: number;
  locked?: boolean;
  hidden?: boolean;
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  lineHeight?: number;
  textAlign?: "left" | "center" | "right";
  fontWeight?: number;
  fontStyle?: "normal" | "italic";
  src?: string;
  arrowKind?: ArrowKind;
  headStart?: ArrowHead;
  headEnd?: ArrowHead;
  points?: Point[];
  sides?: number;
  closed?: boolean;
}

/**
 * A reusable component definition (Phase 2). Built-ins live in code
 * (lib/designSystem.ts); custom ones are captured from nodes and stored
 * here, so they travel with the file and survive reload.
 */
export interface ComponentDefinition {
  id: string;
  name: string;
  source: "builtin" | "custom";
  width: number;
  height: number;
  variants?: string[];
  /** Node specs relative to the component origin (top-left). */
  nodes: ComponentNodeSpec[];
}

/**
 * One placed copy of a component: a group of plain nodes on the canvas
 * plus this record. update_component rebuilds every instance from the
 * definition; detach_component drops the record and leaves plain nodes.
 * (Deliberately NOT live instancing in the renderer: the nodes are
 * ordinary nodes, so every existing tool keeps working on them.)
 */
export interface ComponentInstance {
  id: string;
  componentId: string;
  componentName: string;
  frameId: string;
  /** The groupId shared by the instance's nodes. */
  groupId: string;
  /** Origin, frame-relative. */
  x: number;
  y: number;
  width: number;
  height: number;
  nodeIds: string[];
}

export interface DesignFile {
  id: string;
  name: string;
  pages: Page[];
  /** Token overrides (merged over the built-in defaults). */
  designTokens?: Partial<DesignTokens>;
  /** Custom component definitions captured from nodes. */
  components?: ComponentDefinition[];
  /** Placed component copies. */
  componentInstances?: ComponentInstance[];
}

/** Camera: where the canvas sits on screen, and how big it is. */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

/** Selected node ids. */
export type Selection = string[];
