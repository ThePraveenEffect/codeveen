// Whiteboard toolbar — crisp SVG floating pill at top-centre of the canvas.
import type { ReactNode } from "react";

export type DrawTool =
  | "select"
  | "hand"
  | "rect"
  | "diamond"
  | "ellipse"
  | "triangle"
  | "star"
  | "arrow"
  | "line"
  | "pen"
  | "text"
  | "sticky"
  | "eraser"
  | "laser";

const TOOLS: { id: DrawTool; label: string; key: string; icon: ReactNode }[] = [
  {
    id: "select",
    label: "Select / move",
    key: "V",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 4l6 16 2.5-6.5L20 11 5 4z" />
      </svg>
    ),
  },
  {
    id: "hand",
    label: "Pan canvas",
    key: "H",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 11V6a2 2 0 0 0-4 0v4M14 10V4a2 2 0 0 0-4 0v6M10 10V6a2 2 0 0 0-4 0v8a6 6 0 0 0 12 0v-3z" />
      </svg>
    ),
  },
  {
    id: "rect",
    label: "Rectangle",
    key: "R",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="4" y="5" width="16" height="14" rx="2" />
      </svg>
    ),
  },
  {
    id: "diamond",
    label: "Diamond",
    key: "D",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3l9 9-9 9-9-9 9-9z" />
      </svg>
    ),
  },
  {
    id: "ellipse",
    label: "Ellipse",
    key: "O",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
        <circle cx="12" cy="12" r="8" />
      </svg>
    ),
  },
  {
    id: "triangle",
    label: "Triangle",
    key: "G",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 4 L20 19 L4 19 Z" />
      </svg>
    ),
  },
  {
    id: "star",
    label: "Star",
    key: "S",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
        <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9L12 3.5z" />
      </svg>
    ),
  },
  {
    id: "arrow",
    label: "Arrow (binds to shapes)",
    key: "A",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 12h14M13 6l6 6-6 6" />
      </svg>
    ),
  },
  {
    id: "line",
    label: "Line",
    key: "L",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
        <path d="M5 19L19 5" />
      </svg>
    ),
  },
  {
    id: "pen",
    label: "Freehand pen",
    key: "P",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
      </svg>
    ),
  },
  {
    id: "text",
    label: "Text",
    key: "T",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 6h16M12 6v14M9 20h6" />
      </svg>
    ),
  },
  {
    id: "sticky",
    label: "Sticky note",
    key: "N",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 4h14v11l-5 5H5V4zM14 20v-5h5" />
      </svg>
    ),
  },
  {
    id: "eraser",
    label: "Eraser",
    key: "E",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 20H7L3 16a2 2 0 0 1 0-2.8l9.9-9.9a2 2 0 0 1 2.8 0L21 8.6a2 2 0 0 1 0 2.8L12.4 20" />
      </svg>
    ),
  },
  {
    id: "laser",
    label: "Laser pointer",
    key: "K",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 21c4-1 4-6 8-11 2.5-3 6-4.5 9-5" />
        <circle cx="20" cy="5" r="2.2" fill="currentColor" stroke="none" />
      </svg>
    ),
  },
];

const GROUPS: DrawTool[][] = [
  ["select", "hand"],
  ["rect", "diamond", "ellipse", "triangle", "star", "arrow", "line"],
  ["pen", "text", "sticky", "eraser", "laser"],
];

export function DrawingToolbar({
  tool,
  setTool,
}: {
  tool: DrawTool;
  setTool: (t: DrawTool) => void;
}) {
  const byId = Object.fromEntries(TOOLS.map((t) => [t.id, t])) as Record<DrawTool, (typeof TOOLS)[number]>;
  return (
    <div className="pointer-events-auto flex items-center gap-0.5 rounded-[10px] border border-line bg-panel/95 p-1 shadow-xl backdrop-blur">
      {GROUPS.map((group, gi) => (
        <div key={gi} className="flex items-center gap-0.5">
          {gi > 0 && <span className="mx-0.5 h-5 w-px bg-line" aria-hidden />}
          {group.map((id) => {
            const t = byId[id];
            return (
              <button
                type="button"
                key={t.id}
                title={`${t.label} (${t.key})`}
                aria-label={t.label}
                aria-pressed={tool === t.id}
                onClick={() => setTool(t.id)}
                className={`relative flex h-[30px] w-[30px] items-center justify-center rounded-[7px] transition-colors ${
                  tool === t.id
                    ? "bg-amber text-amber-ink"
                    : "text-muted hover:bg-panel3 hover:text-ink"
                }`}
              >
                {t.icon}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
