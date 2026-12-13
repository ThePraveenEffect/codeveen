// Layout sizes — persisted panel dimensions with sane clamping.
// Every saved value is clamped against the current window on load, so
// a stale size from a bigger monitor (or a bad drag) can never trap
// the layout: sidebars keep the centre column usable, the terminal
// keeps an editor strip visible.
import { useCallback, useEffect, useState } from "react";

export function clampSize(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function loadSize(key: string, min: number, max: number, fallback: number): number {
  try {
    const raw = localStorage.getItem(`codeveen-size-${key}`);
    if (raw === null) return fallback;
    return clampSize(Number(raw), min, max, fallback);
  } catch {
    return fallback;
  }
}

/** A persisted panel size (px, or per-mille for ratios). Max is also
 *  capped at 62% of the window so a sidebar can never swallow the
 *  work area after a window shrink. */
export function usePersistedSize(
  key: string,
  opts: { min: number; max: number; fallback: number },
): [number, (n: number) => void] {
  const cap = () => Math.min(opts.max, Math.max(opts.min, Math.round(window.innerWidth * 0.62)));
  const [size, setSizeState] = useState<number>(() => loadSize(key, opts.min, cap(), opts.fallback));
  const setSize = useCallback(
    (n: number) => {
      const next = clampSize(n, opts.min, cap(), opts.fallback);
      setSizeState(next);
      try {
        localStorage.setItem(`codeveen-size-${key}`, String(next));
      } catch { /* ignore */ }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, opts.min, opts.max, opts.fallback],
  );
  // Re-clamp when the window shrinks so panels never trap the layout.
  useEffect(() => {
    const onResize = () => setSizeState((s) => clampSize(s, opts.min, cap(), opts.fallback));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.min, opts.max, opts.fallback]);
  return [size, setSize];
}

export function usePersistedFlag(key: string, fallback = false): [boolean, (v: boolean | ((p: boolean) => boolean)) => void] {
  const [value, setValueState] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(`codeveen-flag-${key}`);
      return raw === null ? fallback : raw === "1";
    } catch {
      return fallback;
    }
  });
  const setValue = useCallback(
    (v: boolean | ((p: boolean) => boolean)) => {
      setValueState((prev) => {
        const next = typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v;
        try {
          localStorage.setItem(`codeveen-flag-${key}`, next ? "1" : "0");
        } catch { /* ignore */ }
        return next;
      });
    },
    [key],
  );
  return [value, setValue];
}

/** Default terminal height: VS Code's ~30% of the work area. */
export function defaultTerminalHeight(): number {
  return Math.round(Math.max(160, Math.min(520, (window.innerHeight - 70) * 0.3)));
}

/** Hard ceiling for the terminal: always leaves a usable editor strip. */
export function maxTerminalHeight(): number {
  return Math.max(160, window.innerHeight - 260);
}
