// File-tree helpers — pure functions over the FileTreeNode the Rust
// core returns. VS Code pattern: the tree model is separate from the
// tree view; filtering/flattening/revealing are model operations.
import type { FileTreeNode } from "../../shared/types";

export type FlatRow = {
  node: FileTreeNode;
  depth: number;
  expanded: boolean;
};

export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** All ancestor folder paths of `path` inside `root` (for reveal). */
export function ancestorsOf(root: FileTreeNode, path: string): string[] {
  const out: string[] = [];
  let cur = parentPath(path);
  while (cur.length >= root.path.length) {
    out.push(cur);
    if (cur === root.path) break;
    cur = parentPath(cur);
  }
  return out;
}

export function findNode(root: FileTreeNode, path: string): FileTreeNode | null {
  if (root.path === path) return root;
  for (const c of root.children) {
    if (c.path === path) return c;
    if (c.is_dir && path.startsWith(c.path + "/")) {
      const hit = findNode(c, path);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Flatten the visible rows. When `filter` is set, a node shows if it
 * matches or has a matching descendant (VS Code filter behaviour), and
 * matching folders render expanded regardless of the expanded set.
 */
export function flattenTree(
  root: FileTreeNode,
  expanded: Set<string>,
  filter: string,
): FlatRow[] {
  const q = filter.trim().toLowerCase();
  const matches = (n: FileTreeNode): boolean => {
    if (!q) return true;
    if (n.rel.toLowerCase().includes(q) || n.name.toLowerCase().includes(q)) return true;
    return n.children.some(matches);
  };
  const rows: FlatRow[] = [];
  const walk = (node: FileTreeNode, depth: number) => {
    for (const child of node.children) {
      if (!matches(child)) continue;
      const isOpen = q ? true : expanded.has(child.path);
      rows.push({ node: child, depth, expanded: isOpen });
      if (child.is_dir && isOpen) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return rows;
}

export function countFiles(node: FileTreeNode): number {
  if (!node.is_dir) return 1;
  return node.children.reduce((sum, c) => sum + countFiles(c), 0);
}

/** Short label + colour per extension — the VS Code file-icon idea,
 *  done with text chips so it stays crisp at 11px. */
export function fileBadge(ext: string): { label: string; color: string } {
  switch (ext.toLowerCase()) {
    case "ts":
      return { label: "TS", color: "#60a5fa" };
    case "tsx":
      return { label: "TX", color: "#38bdf8" };
    case "js":
      return { label: "JS", color: "#7dd3fc" };
    case "jsx":
      return { label: "JX", color: "#38bdf8" };
    case "rs":
      return { label: "RS", color: "#f07a5c" };
    case "py":
      return { label: "PY", color: "#4ade80" };
    case "md":
      return { label: "MD", color: "#e2e8f0" };
    case "json":
      return { label: "{}", color: "#f07a5c" };
    case "css":
      return { label: "#", color: "#a78bfa" };
    case "html":
      return { label: "<>", color: "#f87171" };
    case "toml":
    case "yml":
    case "yaml":
      return { label: "≡", color: "#94a3b8" };
    case "sh":
      return { label: "$", color: "#34d399" };
    case "svg":
      return { label: "◇", color: "#f472b6" };
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "bmp":
    case "avif":
    case "ico":
      return { label: "▦", color: "#f472b6" };
    case "pdf":
      return { label: "PDF", color: "#f87171" };
    case "lock":
      return { label: "LK", color: "#64748b" };
    default:
      return { label: "·", color: "#5c6070" };
  }
}

const TEXT_EXTS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "rs", "md", "markdown",
  "json", "jsonc", "css", "scss", "less", "html", "htm", "xml", "toml", "py",
  "yml", "yaml", "txt", "svg", "sh", "bash", "zsh", "fish", "sql", "java",
  "c", "h", "cpp", "hpp", "cc", "go", "rb", "php", "swift", "kt", "lua",
  "csv", "tsv", "log", "lock", "ini", "cfg", "env", "gitignore",
  "dockerignore", "editorconfig", "gitattributes", "npmrc", "prettierrc",
  "eslintrc", "babelrc", "",
];

export function isTextExt(ext: string): boolean {
  return TEXT_EXTS.includes(ext.toLowerCase());
}

export function isEditableExt(ext: string): boolean {
  return isTextExt(ext);
}

export type MediaKind = "image" | "pdf";

const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"];

export function mediaKindForPath(path: string): MediaKind | null {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  if (ext === "pdf") return "pdf";
  if (IMAGE_EXTS.includes(ext)) return "image";
  return null;
}
