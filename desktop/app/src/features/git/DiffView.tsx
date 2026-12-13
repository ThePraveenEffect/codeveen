// Diff rendering for the git panel: unified (git's own patch text,
// line-numbered) and side-by-side (rows built from the same hunks,
// so both views always agree with `git diff`).
import type { DiffResult } from "../../shared/types";
import type { DiffMode } from "./gitStore";

type Line = { kind: "add" | "del" | "ctx" | "hunk" | "meta"; text: string; oldNo?: number; newNo?: number };

export function parseUnified(unified: string): Line[] {
  const out: Line[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of unified.split("\n")) {
    if (raw.startsWith("@@")) {
      const m = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldNo = parseInt(m[1], 10);
        newNo = parseInt(m[2], 10);
      }
      out.push({ kind: "hunk", text: raw });
    } else if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ") || raw.startsWith("new file") || raw.startsWith("deleted file") || raw.startsWith("similarity") || raw.startsWith("rename")) {
      out.push({ kind: "meta", text: raw });
    } else if (raw.startsWith("+")) {
      out.push({ kind: "add", text: raw.slice(1), newNo: newNo++ });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", text: raw.slice(1), oldNo: oldNo++ });
    } else if (raw.startsWith("\\")) {
      out.push({ kind: "meta", text: raw });
    } else if (raw.length > 0 || out.length > 0) {
      out.push({ kind: "ctx", text: raw.startsWith(" ") ? raw.slice(1) : raw, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return out;
}

type Row = { left?: Line; right?: Line; hunk?: string; meta?: string };

export function sideBySideRows(lines: Line[]): Row[] {
  const rows: Row[] = [];
  let dels: Line[] = [];
  let adds: Line[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) rows.push({ left: dels[i], right: adds[i] });
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.kind === "del") {
      if (adds.length > 0) flush();
      dels.push(l);
    } else if (l.kind === "add") {
      adds.push(l);
    } else {
      flush();
      if (l.kind === "hunk") rows.push({ hunk: l.text });
      else if (l.kind === "meta") rows.push({ meta: l.text });
      else rows.push({ left: l, right: l });
    }
  }
  flush();
  return rows;
}

const lineBg: Record<Line["kind"], string> = {
  add: "bg-green/10",
  del: "bg-red/10",
  ctx: "",
  hunk: "bg-amber/10 text-amber2",
  meta: "text-faint",
};

function Gutter({ n }: { n?: number }) {
  return (
    <span className="w-[44px] flex-none select-none pr-2 text-right font-mono text-[11px] leading-[19px] text-faint">
      {n ?? ""}
    </span>
  );
}

export function DiffView({ diff, mode }: { diff: DiffResult; mode: DiffMode }) {
  if (diff.binary) {
    return (
      <div className="grid h-full place-items-center text-[13px] text-muted">
        Binary file — no diff preview
      </div>
    );
  }
  if (diff.too_large) {
    return (
      <div className="grid h-full place-items-center text-[13px] text-muted">
        File too large to diff (over 2 MB)
      </div>
    );
  }
  const lines = parseUnified(diff.unified);
  if (lines.length === 0) {
    return (
      <div className="grid h-full place-items-center text-[13px] text-muted">
        No differences
      </div>
    );
  }
  if (mode === "unified") {
    return (
      <div tabIndex={0} data-scroll className="h-full overflow-auto py-2 font-mono text-[12px] leading-[19px] outline-none">
        {lines.map((l, i) => (
          <div key={i} className={`flex px-2 ${lineBg[l.kind]}`}>
            <Gutter n={l.kind === "add" ? undefined : l.oldNo} />
            <Gutter n={l.kind === "del" ? undefined : l.newNo} />
            <span className="w-[14px] flex-none select-none text-center text-faint">
              {l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}
            </span>
            <span className={`whitespace-pre ${l.kind === "add" ? "text-green" : l.kind === "del" ? "text-red" : l.kind === "ctx" ? "text-ink/85" : ""}`}>
              {l.text || " "}
            </span>
          </div>
        ))}
      </div>
    );
  }
  const rows = sideBySideRows(lines);
  return (
    <div tabIndex={0} data-scroll className="h-full overflow-auto py-2 font-mono text-[12px] leading-[19px] outline-none">
      <div className="flex px-2 pb-1 text-[11px] text-faint">
        <span className="flex-1">{diff.original_label}</span>
        <span className="flex-1">{diff.modified_label}</span>
      </div>
      {rows.map((r, i) => {
        if (r.hunk) {
          return (
            <div key={i} className="bg-amber/10 px-2 text-amber2">
              {r.hunk}
            </div>
          );
        }
        if (r.meta) {
          return (
            <div key={i} className="px-2 text-faint">
              {r.meta}
            </div>
          );
        }
        return (
          <div key={i} className="flex px-2">
            <div className={`flex min-w-0 flex-1 ${r.left?.kind === "del" ? "bg-red/10" : ""}`}>
              <Gutter n={r.left?.oldNo} />
              <span className={`whitespace-pre ${r.left?.kind === "del" ? "text-red" : "text-ink/85"}`}>
                {r.left?.text ?? ""}
              </span>
            </div>
            <div className={`flex min-w-0 flex-1 border-l border-line ${r.right?.kind === "add" ? "bg-green/10" : ""}`}>
              <Gutter n={r.right?.newNo} />
              <span className={`whitespace-pre ${r.right?.kind === "add" ? "text-green" : "text-ink/85"}`}>
                {r.right?.text ?? ""}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
