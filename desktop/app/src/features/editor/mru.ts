// Recently-used ordering for the Ctrl+Tab switcher — the behaviour
// people expect from VS Code: Ctrl+Tab cycles back through the files
// you touched, most recent first, NOT the left-to-right tab strip
// order. Ctrl+Shift+Tab walks the same ring the other way.
//
// Pure data in, ordered list out, so it is unit-testable without a
// DOM. Unknown entries at the head of the MRU list are dropped when
// the returned order is computed (a closed tab must not consume a
// slot), but they are kept in the stored list so reopening the file
// from history still finds it recent.

export const MRU_LIMIT = 32;

/** Push `path` to the front, dropping any older entry for it. */
export function touchRecent(recent: readonly string[], path: string, limit = MRU_LIMIT): string[] {
  if (!path) return [...recent];
  const next = [path, ...recent.filter((p) => p !== path)];
  return next.slice(0, Math.max(1, limit));
}

/** Drop paths that are no longer open (closed tabs, removed files). */
export function pruneRecent(recent: readonly string[], open: readonly string[]): string[] {
  const keep = new Set(open);
  return recent.filter((p) => keep.has(p));
}

/** The MRU stack with `current` removed — i.e. what Ctrl+Tab steps through. */
export function mruRing(recent: readonly string[], current: string): string[] {
  return recent.filter((p) => p !== current);
}

/**
 * Next file when cycling. Every open tab is reachable: after the
 * recent ones run out, the ring falls back to the tab order so a
 * file you have not opened yet this session is still one step away
 * (VS Code shows a picker for this; a full ring is closer in spirit
 * than silently stopping).
 */
export function nextInRing(
  recent: readonly string[],
  current: string,
  step: 1 | -1,
  open: readonly string[],
): string | null {
  const opened = new Set(open);
  const ring = [...mruRing(recent, current).filter((p) => opened.has(p)), ...open.filter((p) => !recent.includes(p) && p !== current)];
  if (ring.length === 0) return null;
  if (step === 1) return ring[0];
  // Backwards from the current file: the ring is ordered most-recent
  // first, so "previous" is the LAST entry (the least recently used
  // open file) — the same direction a reverse cycle walks in VS Code.
  return ring[ring.length - 1];
}
