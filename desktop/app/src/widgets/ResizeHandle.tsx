// ResizeHandle — VS Code-style sash for panel edges.
//
// Pointer Events with capture (mouse, pen and touch all work), a 10px
// grab zone around a 1px visual line, hover/drag highlight, rAF-
// throttled updates, double-click resets to the default size, and
// keyboard resizing (arrows, Shift for bigger steps, Home/End for
// min/max). During a drag the body gets .cv-dragging, which stops
// iframes and the xterm canvas from swallowing pointer moves.
import { useCallback, useEffect, useRef, useState } from "react";
import { clampSize } from "../shared/layout";

export function ResizeHandle({
  axis,
  direction,
  size,
  min,
  max,
  onResize,
  onReset,
  label,
  testId,
  disabled = false,
}: {
  /** "x" resizes widths (vertical sash), "y" resizes heights. */
  axis: "x" | "y";
  /** +1 when dragging right/down grows the panel, -1 when it shrinks. */
  direction: 1 | -1;
  size: number;
  min: number;
  max: number | (() => number);
  onResize: (n: number) => void;
  onReset?: () => void;
  label: string;
  testId?: string;
  disabled?: boolean;
}) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startPos: number; startSize: number; pointerId: number } | null>(null);
  const rafRef = useRef<number>(0);
  const pendingRef = useRef<number | null>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  // Refs, not deps: parents pass inline max functions that change
  // identity every render; if apply/endDrag changed identity mid-
  // drag, the unmount-cleanup effect would cancel the drag after
  // its first step.
  const maxRef = useRef(max);
  maxRef.current = max;
  const minRef = useRef(min);
  minRef.current = min;
  const maxNow = useCallback(
    () => (typeof maxRef.current === "function" ? (maxRef.current as () => number)() : (maxRef.current as number)),
    [],
  );
  const apply = useCallback(
    (n: number) => onResizeRef.current(clampSize(n, minRef.current, maxNow(), sizeRef.current)),
    [maxNow],
  );

  const endDrag = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    cancelAnimationFrame(rafRef.current);
    if (pendingRef.current !== null) {
      apply(pendingRef.current);
      pendingRef.current = null;
    }
    setDragging(false);
    document.body.classList.remove("cv-dragging");
    document.body.style.cursor = "";
  }, [apply]);

  useEffect(() => () => endDrag(), [endDrag]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic/inactive pointer: window listeners below still track */
    }
    dragRef.current = {
      startPos: axis === "x" ? e.clientX : e.clientY,
      startSize: sizeRef.current,
      pointerId: e.pointerId,
    };
    setDragging(true);
    document.body.classList.add("cv-dragging");
    document.body.style.cursor = axis === "x" ? "ew-resize" : "ns-resize";

    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d || ev.pointerId !== d.pointerId) return;
      const pos = axis === "x" ? ev.clientX : ev.clientY;
      pendingRef.current = d.startSize + direction * (pos - d.startPos);
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        if (pendingRef.current !== null) {
          apply(pendingRef.current);
          pendingRef.current = null;
        }
      });
    };
    const onUp = (ev: PointerEvent) => {
      if (dragRef.current && ev.pointerId !== dragRef.current.pointerId) return;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      endDrag();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    const step = e.shiftKey ? 32 : 8;
    let delta = 0;
    if (axis === "x") {
      if (e.key === "ArrowRight") delta = step;
      else if (e.key === "ArrowLeft") delta = -step;
    } else {
      if (e.key === "ArrowDown") delta = step;
      else if (e.key === "ArrowUp") delta = -step;
    }
    if (delta !== 0) {
      e.preventDefault();
      apply(sizeRef.current + direction * delta);
    } else if (e.key === "Home") {
      e.preventDefault();
      apply(min);
    } else if (e.key === "End") {
      e.preventDefault();
      apply(maxNow());
    }
  };

  const lineCls = dragging
    ? "bg-amber"
    : "bg-line group-hover:bg-amber/70 group-focus-visible:bg-amber/70";

  return (
    <div
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuenow={Math.round(size)}
      aria-valuemin={min}
      aria-valuemax={Math.round(maxNow())}
      tabIndex={disabled ? -1 : 0}
      data-testid={testId}
      title={`${label} — drag to resize, double-click to reset`}
      onPointerDown={onPointerDown}
      onDoubleClick={() => {
        if (!disabled) onReset?.();
      }}
      onKeyDown={onKeyDown}
      className={
        axis === "x"
          ? `group relative z-30 w-[8px] flex-none touch-none select-none outline-none ${disabled ? "" : "cursor-ew-resize"}`
          : `group relative z-30 h-[8px] flex-none touch-none select-none outline-none ${disabled ? "" : "cursor-ns-resize"}`
      }
      style={axis === "x" ? { marginLeft: -4, marginRight: -4 } : { marginTop: -4, marginBottom: -4 }}
    >
      <span
        className={
          axis === "x"
            ? `absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors ${lineCls}`
            : `absolute inset-x-0 top-1/2 h-px -translate-y-1/2 transition-colors ${lineCls}`
        }
      />
    </div>
  );
}
