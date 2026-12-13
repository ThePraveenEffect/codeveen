// Export a whiteboard DesignFile to Mermaid flowchart syntax.
// Pure function so it can be unit-tested without React or Tauri.
import type { DesignFile, DesignNode } from "./types";

function escapeLabel(text: string): string {
  return text
    .replace(/\r?\n/g, "<br/>")
    .replace(/"/g, "'")
    .trim();
}

function shapeSyntax(id: string, node: DesignNode): string {
  const raw = node.text?.trim() || node.name?.trim() || node.type;
  const label = escapeLabel(raw) || id;
  switch (node.type) {
    case "diamond":
      return `${id}{"${label}"}`;
    case "ellipse":
      return `${id}(["${label}"])`;
    case "triangle":
      return `${id}[/"${label}"\\]`;
    default:
      return `${id}["${label}"]`;
  }
}

export function designToMermaid(doc: DesignFile): string {
  const nodes = doc.pages.flatMap((p) => p.frames.flatMap((f) => f.nodes)).filter((n) => !n.hidden);
  const shapes = nodes.filter(
    (n) => n.type !== "arrow" && n.type !== "line" && n.type !== "path",
  );
  const connectors = nodes.filter((n) => n.type === "arrow" || n.type === "line");

  if (shapes.length === 0) return "flowchart LR\n  empty[\"Empty board\"]";

  const idMap = new Map<string, string>();
  shapes.forEach((n, idx) => idMap.set(n.id, `N${idx + 1}`));

  const lines: string[] = ["flowchart LR"];
  for (const s of shapes) {
    lines.push(`  ${shapeSyntax(idMap.get(s.id)!, s)}`);
  }

  for (const c of connectors) {
    const fromId = c.startBinding ? idMap.get(c.startBinding) : undefined;
    const toId = c.endBinding ? idMap.get(c.endBinding) : undefined;
    if (!fromId || !toId) continue;
    const edgeOp = c.type === "arrow" ? "-->" : "---";
    const lbl = c.text?.trim() ? escapeLabel(c.text) : "";
    lines.push(lbl ? `  ${fromId} ${edgeOp}|"${lbl}"| ${toId}` : `  ${fromId} ${edgeOp} ${toId}`);
  }

  return lines.join("\n");
}
