// Whiteboard style panel — Excalidraw's left-hand panel: stroke and
// background swatches, fill style, stroke width/style, sloppiness,
// edges, font size, opacity, and shape actions. It edits the current
// selection, or the style the next shape will be drawn with. No
// X/Y/W/H fields, no layers, no frames — this is a whiteboard, not
// a UI-design tool.

import type { ProjectFile, Thread } from "../../shared/types";
import type { AlignEdge } from "./engine/align";
import type { DesignNode } from "./engine/types";

export interface BoardStyle {
  stroke: string;
  fill: string;
  fillStyle: "solid" | "hachure" | "cross";
  strokeWidth: number;
  strokeDash: number[] | undefined;
  rough: boolean;
  cornerRadius: number;
  opacity: number;
  fontSize: number;
  labelColor: string;
}

export const STROKE_SWATCHES = [
  "#E8E8EC",
  "#e45a3a",
  "#F87171",
  "#34D399",
  "#60A5FA",
  "#A78BFA",
  "#F472B6",
  "#0F172A",
];

export const FILL_SWATCHES = [
  "",
  "#f0ab9a", // Crown Night blush sticky (no yellow)
  "#FBCFE8",
  "#A7F3D0",
  "#BFDBFE",
  "#DDD6FE",
  "#e45a3a",
  "#0D9488",
  "#334155",
];

export function StylePanel({
  style,
  onStyle,
  selectionCount,
  showFill,
  showText,
  onDuplicate,
  onDelete,
  onFront,
  onBack,
  onGroup,
  onUngroup,
  onAddLabel,
  onAlign,
  onDistribute,
  onFlip,
  arrowKind,
  headStart,
  headEnd,
  onArrowPatch,
  selectedLink,
  files,
  threads,
  onSetLink,
  onOpenLink,
}: {
  style: BoardStyle;
  onStyle: (patch: Partial<BoardStyle>) => void;
  selectionCount: number;
  showFill: boolean;
  showText: boolean;
  onDuplicate: () => void;
  onDelete: () => void;
  onFront: () => void;
  onBack: () => void;
  onGroup: () => void;
  onUngroup: () => void;
  onAddLabel: () => void;
  onAlign?: (edge: AlignEdge) => void;
  onDistribute?: (axis: "x" | "y") => void;
  onFlip?: (axis: "x" | "y") => void;
  /** Arrow/line controls, present when the single selection is one. */
  arrowKind?: DesignNode["arrowKind"];
  headStart?: DesignNode["headStart"];
  headEnd?: DesignNode["headEnd"];
  onArrowPatch?: (patch: Partial<Pick<DesignNode, "arrowKind" | "headStart" | "headEnd">>) => void;
  selectedLink?: DesignNode["link"];
  files?: ProjectFile[];
  threads?: Thread[];
  onSetLink?: (link: DesignNode["link"] | undefined) => void;
  onOpenLink?: (link: NonNullable<DesignNode["link"]>) => void;
}) {
  const dashKind =
    !style.strokeDash || style.strokeDash.length === 0
      ? "solid"
      : style.strokeDash[0] <= 2
        ? "dotted"
        : "dashed";
  return (
    <div data-scroll className="pointer-events-auto max-h-[70vh] w-[188px] overflow-y-auto rounded-[10px] border border-line bg-panel/95 p-2.5 shadow-xl backdrop-blur">
      <Row label="Stroke">
        <div className="flex flex-wrap gap-1">
          {STROKE_SWATCHES.map((c) => (
            <Swatch
              key={c}
              color={c}
              active={style.stroke === c}
              onClick={() => onStyle({ stroke: c })}
            />
          ))}
          <input
            type="color"
            title="Custom stroke colour"
            value={/^#[0-9a-f]{6}$/i.test(style.stroke) ? style.stroke : "#E8E8EC"}
            onChange={(e) => onStyle({ stroke: e.target.value })}
            className="h-[20px] w-[20px] cursor-pointer rounded-[5px] border border-line bg-transparent p-0"
          />
        </div>
      </Row>

      {showFill && (
        <>
          <Row label="Background">
            <div className="flex flex-wrap gap-1">
              {FILL_SWATCHES.map((c) => (
                <Swatch
                  key={c || "none"}
                  color={c}
                  active={style.fill === c}
                  onClick={() => onStyle({ fill: c })}
                />
              ))}
              <input
                type="color"
                title="Custom background colour"
                value={/^#[0-9a-f]{6}$/i.test(style.fill) ? style.fill : "#f0ab9a"}
                onChange={(e) => onStyle({ fill: e.target.value })}
                className="h-[20px] w-[20px] cursor-pointer rounded-[5px] border border-line bg-transparent p-0"
              />
            </div>
          </Row>
          <Row label="Fill">
            <Seg
              options={[
                ["solid", "Solid"],
                ["hachure", "Hatch"],
                ["cross", "Cross"],
              ]}
              value={style.fillStyle}
              onPick={(v) => onStyle({ fillStyle: v as BoardStyle["fillStyle"] })}
            />
          </Row>
        </>
      )}

      <Row label="Stroke width">
        <Seg
          options={[
            ["1.5", "Thin"],
            ["2.5", "Bold"],
            ["4", "Fat"],
          ]}
          value={String(style.strokeWidth)}
          onPick={(v) => onStyle({ strokeWidth: Number(v) })}
        />
      </Row>
      <Row label="Stroke style">
        <Seg
          options={[
            ["solid", "—"],
            ["dashed", "╌"],
            ["dotted", "···"],
          ]}
          value={dashKind}
          onPick={(v) =>
            onStyle({
              strokeDash: v === "solid" ? undefined : v === "dashed" ? [8, 6] : [1.5, 5],
            })
          }
        />
      </Row>
      <Row label="Sloppiness">
        <Seg
          options={[
            ["sketch", "Sketch"],
            ["clean", "Clean"],
          ]}
          value={style.rough ? "sketch" : "clean"}
          onPick={(v) => onStyle({ rough: v === "sketch" })}
        />
      </Row>
      {showFill && (
        <Row label="Edges">
          <Seg
            options={[
              ["0", "Sharp"],
              ["12", "Round"],
            ]}
            value={style.cornerRadius > 0 ? "12" : "0"}
            onPick={(v) => onStyle({ cornerRadius: Number(v) })}
          />
        </Row>
      )}

      {showText && (
        <>
          <Row label="Text colour">
            <div className="flex flex-wrap gap-1">
              {STROKE_SWATCHES.map((c) => (
                <Swatch
                  key={c}
                  color={c}
                  active={style.labelColor === c}
                  onClick={() => onStyle({ labelColor: c })}
                />
              ))}
            </div>
          </Row>
          <Row label="Font size">
            <Seg
              options={[
                ["16", "S"],
                ["20", "M"],
                ["28", "L"],
                ["36", "XL"],
              ]}
              value={String(style.fontSize)}
              onPick={(v) => onStyle({ fontSize: Number(v) })}
            />
          </Row>
        </>
      )}

      <Row label={`Opacity ${Math.round(style.opacity * 100)}%`}>
        <input
          type="range"
          min={10}
          max={100}
          value={Math.round(style.opacity * 100)}
          onChange={(e) => onStyle({ opacity: Number(e.target.value) / 100 })}
          className="w-full accent-amber"
        />
      </Row>

      {onArrowPatch && (
        <>
          <Row label="Arrow shape">
            <Seg
              options={[["straight", "Straight"], ["curved", "Curved"]]}
              value={arrowKind ?? "straight"}
              onPick={(v) => onArrowPatch({ arrowKind: v as DesignNode["arrowKind"] })}
            />
          </Row>
          <Row label="Arrowheads">
            <div className="flex flex-col gap-1">
              <Seg
                options={[["triangle", "▶ End"], ["open", "› End"], ["diamond", "◆ End"], ["dot", "● End"], ["none", "No end"]]}
                value={headEnd ?? "triangle"}
                onPick={(v) => onArrowPatch({ headEnd: v as DesignNode["headEnd"] })}
              />
              <Seg
                options={[["none", "No start"], ["triangle", "◀ Start"], ["open", "‹ Start"], ["diamond", "◆ Start"], ["dot", "● Start"]]}
                value={headStart ?? "none"}
                onPick={(v) => onArrowPatch({ headStart: v as DesignNode["headStart"] })}
              />
            </div>
          </Row>
        </>
      )}

      {selectionCount > 0 && (
        <div className="mt-1 border-t border-line pt-2">
          <div className="grid grid-cols-2 gap-1">
            <Act onClick={onAddLabel}>Add text</Act>
            <Act onClick={onDuplicate}>Duplicate</Act>
            {onFlip && <Act onClick={() => onFlip("x")}>Flip horizontal</Act>}
            {onFlip && <Act onClick={() => onFlip("y")}>Flip vertical</Act>}
            <Act onClick={onFront}>To front</Act>
            <Act onClick={onBack}>To back</Act>
            {selectionCount > 1 ? (
              <Act onClick={onGroup}>Group</Act>
            ) : (
              <Act onClick={onUngroup}>Ungroup</Act>
            )}
            <button
              onClick={onDelete}
              className="rounded-[6px] border border-red/30 bg-red/10 px-2 py-1 text-[11px] text-red hover:bg-red/20"
            >
              Delete
            </button>
          </div>
          <div className="mt-1.5 text-[10px] leading-relaxed text-faint">
            Double-click a shape to write inside it. Arrows dropped on a
            shape stay attached when it moves.
          </div>
          {selectionCount >= 2 && onAlign && (
            <div className="mt-2 border-t border-line pt-2">
              <div className="mb-1 text-[10px] font-semibold tracking-[0.08em] text-faint">
                ALIGN &amp; DISTRIBUTE
              </div>
              <div className="grid grid-cols-3 gap-1">
                <Act onClick={() => onAlign("left")}>Left</Act>
                <Act onClick={() => onAlign("centerX")}>Center</Act>
                <Act onClick={() => onAlign("right")}>Right</Act>
                <Act onClick={() => onAlign("top")}>Top</Act>
                <Act onClick={() => onAlign("middleY")}>Middle</Act>
                <Act onClick={() => onAlign("bottom")}>Bottom</Act>
              </div>
              {selectionCount >= 3 && onDistribute && (
                <div className="mt-1 grid grid-cols-2 gap-1">
                  <Act onClick={() => onDistribute("x")}>Space H</Act>
                  <Act onClick={() => onDistribute("y")}>Space V</Act>
                </div>
              )}
            </div>
          )}
          {selectionCount === 1 && onSetLink && (
            <div className="mt-2 border-t border-line pt-2">
              <div className="mb-1 text-[10px] font-semibold tracking-[0.08em] text-faint">
                LINK TO CODE / THREAD
              </div>
              {selectedLink ? (
                <div className="flex flex-col gap-1">
                  <div className="truncate rounded-[6px] border border-amber/35 bg-amber/10 px-2 py-1 font-mono text-[10.5px] text-amber2">
                    {selectedLink.kind}: {selectedLink.label}
                  </div>
                  <div className="flex gap-1">
                    {onOpenLink && (
                      <button
                        onClick={() => onOpenLink(selectedLink)}
                        className="flex-1 rounded-[6px] bg-amber px-2 py-1 text-[10.5px] font-semibold text-amber-ink"
                      >
                        Open ↗
                      </button>
                    )}
                    <button
                      onClick={() => onSetLink(undefined)}
                      className="rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[10.5px] text-muted hover:text-red"
                    >
                      Unlink
                    </button>
                  </div>
                </div>
              ) : (
                <select
                  value=""
                  onChange={(e) => {
                    const val = e.target.value;
                    if (!val) return;
                    const sep = val.indexOf(":");
                    const kind = val.slice(0, sep) as "file" | "thread";
                    const target = val.slice(sep + 1);
                    const label =
                      kind === "file"
                        ? files?.find((f) => f.path === target)?.name || target.split("/").pop() || target
                        : threads?.find((t) => t.id === target)?.title || target;
                    onSetLink({ kind, target, label });
                  }}
                  className="w-full rounded-[6px] border border-line bg-panel2 px-1.5 py-1 text-[11px] text-muted outline-none"
                >
                  <option value="">Attach file or thread…</option>
                  {(files ?? []).slice(0, 80).map((f) => (
                    <option key={f.path} value={`file:${f.path}`}>
                      File: {f.rel}
                    </option>
                  ))}
                  {(threads ?? []).slice(0, 30).map((t) => (
                    <option key={t.id} value={`thread:${t.id}`}>
                      Thread: {t.title.slice(0, 32)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-2">
      <div className="mb-1 text-[10px] font-semibold tracking-[0.08em] text-faint">
        {label}
      </div>
      {children}
    </div>
  );
}

function Swatch({
  color,
  active,
  onClick,
}: {
  color: string;
  active: boolean;
  onClick: () => void;
}) {
  if (color === "") {
    return (
      <button
        title="Transparent"
        onClick={onClick}
        className={`flex h-[20px] w-[20px] items-center justify-center rounded-[5px] border text-[10px] text-faint ${
          active ? "border-amber ring-1 ring-amber/60" : "border-line"
        }`}
        style={{
          background:
            "repeating-conic-gradient(#3a3f4a 0% 25%, #23262e 0% 50%) 0 0/8px 8px",
        }}
      >
        ∅
      </button>
    );
  }
  return (
    <button
      title={color}
      onClick={onClick}
      className={`h-[20px] w-[20px] rounded-[5px] border ${
        active ? "border-amber ring-1 ring-amber/60" : "border-line"
      }`}
      style={{ background: color }}
    />
  );
}

function Seg({
  options,
  value,
  onPick,
}: {
  options: [string, string][];
  value: string;
  onPick: (v: string) => void;
}) {
  return (
    <div className="flex gap-0.5 rounded-[7px] border border-line bg-panel2 p-0.5">
      {options.map(([v, label]) => (
        <button
          key={v}
          onClick={() => onPick(v)}
          className={`flex-1 rounded-[5px] px-1 py-1 text-[10.5px] ${
            value === v ? "bg-amber font-semibold text-amber-ink" : "text-muted hover:text-ink"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function Act({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className="rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-ink"
    >
      {children}
    </button>
  );
}
