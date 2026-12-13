// Pure formatting/search helpers (base layer: no imports from above).
import type { BridgeMessage } from "./types";

export function firstLine(t: string, max = 54): string {
  const line =
    (t || "")
      .split("\n")
      .map((x) => x.trim())
      .find((x) => x.length > 0) || "(empty message)";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function fmtTime(m: BridgeMessage): string {
  const d = new Date(m.ts);
  if (!isNaN(d.getTime()))
    return d.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  return m.id.slice(8, 10) + ":" + m.id.slice(10, 12);
}

export function fmtClock(): string {
  return new Date().toLocaleTimeString("en-IN", { hour12: false });
}

export function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() || path;
}

export function relLabel(path: string): string {
  return path
    .replace(/^.*\/Work\/codeveen\//, "")
    .replace(/^.*\/Products\/CodeVeen\//, "notes/");
}

export function fuzzyScore(query: string, label: string): number {
  const q = query.toLowerCase();
  const l = label.toLowerCase();
  if (!q) return 1;
  if (l.includes(q)) return 100 - l.indexOf(q);
  let qi = 0;
  for (let i = 0; i < l.length && qi < q.length; i++) if (l[i] === q[qi]) qi++;
  return qi === q.length ? 10 : -1;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
