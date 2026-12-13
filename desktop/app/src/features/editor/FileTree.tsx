// Explorer tree — VS Code's Explorer, CodeVeen-sized: collapsible
// folders with indent guides, inline create/rename, right-click menu,
// drag-to-move, keyboard (F2 / Delete / arrows). The view owns no
// disk state: every mutation goes through callbacks into the Rust
// file service, then the tree is re-read from disk.
import { useEffect, useMemo, useRef, useState } from "react";
import { ICONS, Icon } from "../../shared/icons";
import type { FileTreeNode } from "../../shared/types";
import { plainError } from "../../shared/toast";
import { countFiles, fileBadge, flattenTree, parentPath } from "./tree";

export type TreeSection = { id: "project" | "notes"; title: string; root: FileTreeNode | null };

type EditState =
  | { mode: "create-file" | "create-folder"; parentPath: string; depth: number }
  | { mode: "rename"; path: string; depth: number };

type MenuState = { x: number; y: number; node: FileTreeNode };

export function FileTree({
  sections,
  activePath,
  dirtyPaths,
  expanded,
  filter,
  createSignal,
  revealSignal,
  onToggle,
  onExpand,
  onOpenFile,
  onCreate,
  onRename,
  onDelete,
  onMove,
  onCopy,
  onOpenToSide,
}: {
  sections: TreeSection[];
  activePath: string | null;
  dirtyPaths: Set<string>;
  expanded: Set<string>;
  filter: string;
  createSignal: { kind: "file" | "folder"; nonce: number } | null;
  revealSignal?: { path: string; nonce: number } | null;
  onOpenToSide?: (path: string) => void;
  onToggle: (path: string) => void;
  onExpand: (paths: string[]) => void;
  onOpenFile: (path: string) => void;
  onCreate: (parentPath: string, name: string, kind: "file" | "folder") => Promise<string>;
  onRename: (path: string, newName: string) => Promise<string>;
  onDelete: (path: string) => Promise<void>;
  onMove: (src: string, destDir: string) => Promise<void>;
  onCopy: (src: string, destDir: string) => Promise<void>;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [edit, setEdit] = useState<EditState | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<FileTreeNode | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (edit) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [edit]);

  useEffect(() => {
    if (!createSignal) return;
    const first = sections.find((s) => s.root)?.root;
    if (!first) return;
    const parent =
      selected && isDirPath(sections, selected) ? selected : selected ? parentPath(selected) : first.path;
    startCreate(parent, createSignal.kind === "file" ? "create-file" : "create-folder");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createSignal?.nonce]);

  // Reveal: select the row and scroll it into view (editor tab menu,
  // explorer toolbar button, opening a file from search/palette).
  useEffect(() => {
    if (!revealSignal) return;
    setSelected(revealSignal.path);
    const t = setTimeout(() => {
      const el = document.querySelector(`[data-tree-path="${CSS.escape(revealSignal.path)}"]`);
      el?.scrollIntoView({ block: "center" });
    }, 60);
    return () => clearTimeout(t);
  }, [revealSignal?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const startCreate = (parent: string, mode: "create-file" | "create-folder") => {
    onExpand([parent]);
    setError("");
    setEdit({ mode, parentPath: parent, depth: depthOf(sections, parent) + 1 });
  };

  const commitEdit = async (value: string) => {
    if (!edit) return;
    const name = value.trim();
    if (!name) {
      setEdit(null);
      return;
    }
    try {
      if (edit.mode === "rename") {
        const next = await onRename(edit.path, name);
        setSelected(next);
        if (activePath === edit.path) onOpenFile(next);
      } else {
        const created = await onCreate(edit.parentPath, name, edit.mode === "create-file" ? "file" : "folder");
        setSelected(created);
        if (edit.mode === "create-file") onOpenFile(created);
        else onExpand([created]);
      }
      setEdit(null);
      setError("");
    } catch (e) {
      setError(plainError(e));
      inputRef.current?.focus();
    }
  };

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn();
      setError("");
    } catch (e) {
      setError(plainError(e));
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  };

  const onRowKey = (e: React.KeyboardEvent) => {
    if (edit) return;
    if (!selected) return;
    if (e.key === "F2") {
      e.preventDefault();
      setEdit({ mode: "rename", path: selected, depth: depthOf(sections, selected) });
    } else if (e.key === "Delete") {
      e.preventDefault();
      const node = findInSections(sections, selected);
      if (node) setPendingDelete(node);
    } else if (e.key === "ArrowRight") {
      if (isDirPath(sections, selected) && !expanded.has(selected)) onToggle(selected);
    } else if (e.key === "ArrowLeft") {
      if (isDirPath(sections, selected) && expanded.has(selected)) onToggle(selected);
      else setSelected(parentPath(selected));
    } else if (e.key === "Enter") {
      if (isDirPath(sections, selected)) onToggle(selected);
      else onOpenFile(selected);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onRowKey} tabIndex={0}>
      {error && (
        <div className="mx-2 mb-1 rounded-[7px] border border-red/30 bg-red/10 px-2.5 py-1.5 text-[11.5px] text-red">
          {error}
        </div>
      )}
      <div
        tabIndex={0}
        data-scroll
        data-testid="explorer-scroll"
        className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3 outline-none"
        onContextMenu={(e) => {
          // Right-click on empty space: create at the workspace root.
          if (e.target === e.currentTarget) {
            const root = sections.find((s) => s.root)?.root;
            if (root) {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, node: root });
            }
          }
        }}
      >
        {sections.map((section) => (
          <Section
            key={section.id}
            section={section}
            activePath={activePath}
            selected={selected}
            dirtyPaths={dirtyPaths}
            expanded={expanded}
            filter={filter}
            edit={edit}
            inputRef={inputRef}
            dragOver={dragOver}
            onSelect={setSelected}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
            onStartCreate={startCreate}
            onStartRename={(path) => setEdit({ mode: "rename", path, depth: depthOf(sections, path) })}
            onAskDelete={setPendingDelete}
            onCommitEdit={commitEdit}
            onCancelEdit={() => setEdit(null)}
            onMenu={(x, y, node) => setMenu({ x, y, node })}
            onDragOver={setDragOver}
            onDropMove={(src, dest) => run(() => onMove(src, dest))}
          />
        ))}
        {sections.every((s) => !s.root) && (
          <div className="px-2.5 py-4 text-[12px] leading-relaxed text-faint">
            No files loaded. In the desktop app this is your real project
            tree — folders, files, everything. Use Refresh if it stays empty.
          </div>
        )}
      </div>

      {pendingDelete && (
        <div className="mx-2 mb-2 rounded-[8px] border border-red/30 bg-panel2 px-3 py-2 text-[12px]">
          <div className="mb-1.5">
            Delete <span className="font-mono text-ink">{pendingDelete.name}</span>
            {pendingDelete.is_dir ? " and everything inside it" : ""}? It moves to trash — Undo
            stays available.
          </div>
          <div className="flex gap-1.5">
            <button
              className="rounded-[6px] bg-red px-2.5 py-1 font-semibold text-white"
              onClick={() => {
                const node = pendingDelete;
                setPendingDelete(null);
                run(() => onDelete(node.path));
              }}
            >
              Delete
            </button>
            <button
              className="rounded-[6px] border border-line bg-panel3 px-2.5 py-1 text-muted"
              onClick={() => setPendingDelete(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {menu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div
            className="fixed z-50 w-[220px] rounded-[9px] border border-line2 bg-panel2 py-1 shadow-2xl"
            style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - 280) }}
          >
            {!menu.node.is_dir && (
              <MenuItem label="Open" onClick={() => { onOpenFile(menu.node.path); setMenu(null); }} />
            )}
            {!menu.node.is_dir && onOpenToSide && (
              <MenuItem label="Open to the Side" hint="Ctrl+\" onClick={() => { onOpenToSide(menu.node.path); setMenu(null); }} />
            )}
            <MenuItem label="New File…" onClick={() => { startCreate(menu.node.is_dir ? menu.node.path : parentPath(menu.node.path), "create-file"); setMenu(null); }} />
            <MenuItem label="New Folder…" onClick={() => { startCreate(menu.node.is_dir ? menu.node.path : parentPath(menu.node.path), "create-folder"); setMenu(null); }} />
            <div className="my-1 border-t border-line" />
            <MenuItem label="Rename…" hint="F2" onClick={() => { setEdit({ mode: "rename", path: menu.node.path, depth: depthOf(sections, menu.node.path) }); setMenu(null); }} />
            <MenuItem label="Duplicate" onClick={() => { const n = menu.node; setMenu(null); run(() => onCopy(n.path, parentPath(n.path))); }} />
            <MenuItem label="Copy Path" onClick={() => { copyText(menu.node.path); setMenu(null); }} />
            <MenuItem label="Copy Relative Path" onClick={() => { copyText(menu.node.rel); setMenu(null); }} />
            <div className="my-1 border-t border-line" />
            <MenuItem label="Delete…" hint="Del" danger onClick={() => { setPendingDelete(menu.node); setMenu(null); }} />
          </div>
        </>
      )}
    </div>
  );
}

function MenuItem({ label, hint, danger, onClick }: { label: string; hint?: string; danger?: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center px-3 py-1.5 text-left text-[12px] ${danger ? "text-red hover:bg-red/10" : "text-ink hover:bg-panel3"}`}
    >
      <span>{label}</span>
      {hint && <span className="ml-auto text-[10.5px] text-faint">{hint}</span>}
    </button>
  );
}

function Section(props: {
  section: TreeSection;
  activePath: string | null;
  selected: string | null;
  dirtyPaths: Set<string>;
  expanded: Set<string>;
  filter: string;
  edit: EditState | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  dragOver: string | null;
  onSelect: (p: string) => void;
  onToggle: (p: string) => void;
  onOpenFile: (p: string) => void;
  onStartCreate: (parent: string, mode: "create-file" | "create-folder") => void;
  onStartRename: (path: string) => void;
  onAskDelete: (node: FileTreeNode) => void;
  onCommitEdit: (value: string) => void;
  onCancelEdit: () => void;
  onMenu: (x: number, y: number, node: FileTreeNode) => void;
  onDragOver: (p: string | null) => void;
  onDropMove: (src: string, dest: string) => void;
}) {
  const { section } = props;
  const rows = useMemo(
    () => (section.root ? flattenTree(section.root, props.expanded, props.filter) : []),
    [section.root, props.expanded, props.filter],
  );
  if (!section.root) return null;
  const root = section.root;
  const creatingAtRoot = props.edit && props.edit.mode !== "rename" && props.edit.parentPath === root.path;

  return (
    <div className="mb-2">
      <div
        className={`group flex items-center gap-1.5 rounded-[6px] px-2 py-1.5 ${props.dragOver === root.path ? "bg-amber/15 outline outline-1 outline-amber/50" : ""}`}
        onDragOver={(e) => { e.preventDefault(); props.onDragOver(root.path); }}
        onDragLeave={() => props.onDragOver(null)}
        onDrop={(e) => { e.preventDefault(); props.onDragOver(null); const src = e.dataTransfer.getData("text/codeveen-path"); if (src) props.onDropMove(src, root.path); }}
        onClick={() => props.onSelect(root.path)}
        onContextMenu={(e) => { e.preventDefault(); props.onSelect(root.path); props.onMenu(e.clientX, e.clientY, root); }}
      >
        <span className="text-faint"><Icon d={ICONS.folder} size={13} /></span>
        <span className="text-[10.5px] font-bold tracking-[0.12em] text-muted">
          {section.title} · {countFiles(root)}
        </span>
        <span className="ml-auto hidden gap-0.5 group-hover:flex">
          <MiniBtn title="New file" onClick={() => props.onStartCreate(root.path, "create-file")}><Icon d={ICONS.file} size={12} /></MiniBtn>
          <MiniBtn title="New folder" onClick={() => props.onStartCreate(root.path, "create-folder")}><Icon d={ICONS.folder} size={12} /></MiniBtn>
        </span>
      </div>

      {creatingAtRoot && props.edit && props.edit.mode !== "rename" && (
        <EditRow depth={0} kind={props.edit.mode} inputRef={props.inputRef} onCommit={props.onCommitEdit} onCancel={props.onCancelEdit} />
      )}

      {rows.map(({ node, depth, expanded: isOpen }) => {
        const isActive = props.activePath === node.path;
        const isSelected = props.selected === node.path;
        const renaming = props.edit?.mode === "rename" && props.edit.path === node.path;
        const creatingHere = props.edit && props.edit.mode !== "rename" && props.edit.parentPath === node.path;
        const badge = fileBadge(node.ext);
        return (
          <div key={node.path}>
            <div
              data-tree-path={node.path}
              draggable={!renaming}
              onDragStart={(e) => { e.dataTransfer.setData("text/codeveen-path", node.path); e.dataTransfer.effectAllowed = "move"; }}
              onDragOver={node.is_dir ? (e) => { e.preventDefault(); props.onDragOver(node.path); } : undefined}
              onDragLeave={node.is_dir ? () => props.onDragOver(null) : undefined}
              onDrop={node.is_dir ? (e) => { e.preventDefault(); props.onDragOver(null); const src = e.dataTransfer.getData("text/codeveen-path"); if (src && src !== node.path) props.onDropMove(src, node.path); } : undefined}
              onClick={() => {
                props.onSelect(node.path);
                if (node.is_dir) props.onToggle(node.path);
                else props.onOpenFile(node.path);
              }}
              onContextMenu={(e) => { e.preventDefault(); props.onSelect(node.path); props.onMenu(e.clientX, e.clientY, node); }}
              className={`group flex cursor-pointer items-center gap-1 rounded-[6px] py-[3px] pr-1.5 text-[12px] ${
                props.dragOver === node.path
                  ? "bg-amber/15 outline outline-1 outline-amber/50"
                  : isActive
                    ? "bg-amber/12 text-ink"
                    : isSelected
                      ? "bg-panel3 text-ink"
                      : "text-muted hover:bg-panel2 hover:text-ink"
              }`}
              style={{ paddingLeft: 8 + depth * 14 }}
              title={node.rel}
            >
              <span className="relative flex w-[13px] flex-none justify-center text-faint">
                {depth > 0 && <span className="absolute -left-[8px] top-0 h-full border-l border-line" />}
                {node.is_dir ? (
                  <span className={`inline-block transition-transform ${isOpen ? "rotate-90" : ""}`}>›</span>
                ) : null}
              </span>
              {node.is_dir ? (
                <span className={isOpen ? "text-amber2" : "text-faint"}><Icon d={ICONS.folder} size={13} /></span>
              ) : (
                <span
                  className="flex h-[15px] w-[19px] flex-none items-center justify-center rounded-[3px] font-mono text-[8px] font-bold"
                  style={{ color: badge.color, background: `${badge.color}1f` }}
                >
                  {badge.label}
                </span>
              )}
              {renaming ? (
                <input
                  ref={props.inputRef}
                  defaultValue={node.name}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") props.onCommitEdit((e.target as HTMLInputElement).value);
                    if (e.key === "Escape") props.onCancelEdit();
                  }}
                  onBlur={(e) => props.onCommitEdit(e.target.value)}
                  className="min-w-0 flex-1 rounded-[4px] border border-amber/50 bg-panel px-1.5 py-0.5 font-mono text-[12px] text-ink outline-none"
                />
              ) : (
                <span className={`truncate ${node.is_dir ? "font-medium" : "font-mono text-[11.5px]"}`}>{node.name}</span>
              )}
              {props.dirtyPaths.has(node.path) && <span className="ml-1 h-1.5 w-1.5 flex-none rounded-full bg-amber" title="Unsaved changes" />}
              {!renaming && (
                <span className="ml-auto hidden flex-none gap-0.5 group-hover:flex">
                  <MiniBtn title="New file" onClick={(e) => { e.stopPropagation(); props.onStartCreate(node.is_dir ? node.path : parentPath(node.path), "create-file"); }}><Icon d={ICONS.file} size={11} /></MiniBtn>
                  <MiniBtn title="New folder" onClick={(e) => { e.stopPropagation(); props.onStartCreate(node.is_dir ? node.path : parentPath(node.path), "create-folder"); }}><Icon d={ICONS.folder} size={11} /></MiniBtn>
                  <MiniBtn title="Rename" onClick={(e) => { e.stopPropagation(); props.onStartRename(node.path); }}><span className="text-[10px] font-bold">Aa</span></MiniBtn>
                  <MiniBtn title="Delete" onClick={(e) => { e.stopPropagation(); props.onAskDelete(node); }}><Icon d={ICONS.trash} size={11} /></MiniBtn>
                </span>
              )}
            </div>
            {creatingHere && props.edit && props.edit.mode !== "rename" && (
              <EditRow depth={depth + 1} kind={props.edit.mode} inputRef={props.inputRef} onCommit={props.onCommitEdit} onCancel={props.onCancelEdit} />
            )}
          </div>
        );
      })}
      {rows.length === 0 && (
        <div className="px-3 py-2 text-[11.5px] text-faint">
          {props.filter ? "Nothing matches the filter." : "Empty — hover the folder name to add a file."}
        </div>
      )}
    </div>
  );
}

function EditRow({ depth, kind, inputRef, onCommit, onCancel }: {
  depth: number;
  kind: "create-file" | "create-folder";
  inputRef: React.RefObject<HTMLInputElement | null>;
  onCommit: (v: string) => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex items-center gap-1 py-[3px] pr-1.5" style={{ paddingLeft: 8 + depth * 14 + 13 }}>
      <span className="text-amber2"><Icon d={kind === "create-file" ? ICONS.file : ICONS.folder} size={13} /></span>
      <input
        ref={inputRef}
        placeholder={kind === "create-file" ? "name.ts — folders/with/slashes ok" : "folder-name"}
        onKeyDown={(e) => {
          if (e.key === "Enter") onCommit((e.target as HTMLInputElement).value);
          if (e.key === "Escape") onCancel();
        }}
        onBlur={(e) => (e.target.value.trim() ? onCommit(e.target.value) : onCancel())}
        className="min-w-0 flex-1 rounded-[4px] border border-amber/50 bg-panel px-1.5 py-0.5 font-mono text-[12px] text-ink outline-none placeholder:text-faint"
      />
    </div>
  );
}

function MiniBtn({ title, onClick, children }: { title: string; onClick: (e: React.MouseEvent) => void; children: React.ReactNode }) {
  return (
    <button title={title} onClick={onClick} className="flex h-[18px] w-[18px] items-center justify-center rounded-[4px] text-faint hover:bg-panel3 hover:text-ink">
      {children}
    </button>
  );
}

function findInSections(sections: TreeSection[], path: string): FileTreeNode | null {
  for (const s of sections) {
    if (!s.root) continue;
    const hit = findDeep(s.root, path);
    if (hit) return hit;
  }
  return null;
}

function findDeep(node: FileTreeNode, path: string): FileTreeNode | null {
  if (node.path === path) return node;
  for (const c of node.children) {
    const hit = findDeep(c, path);
    if (hit) return hit;
  }
  return null;
}

function isDirPath(sections: TreeSection[], path: string): boolean {
  return findInSections(sections, path)?.is_dir ?? false;
}

function depthOf(sections: TreeSection[], path: string): number {
  for (const s of sections) {
    if (!s.root) continue;
    if (path === s.root.path) return 0;
    if (path.startsWith(s.root.path + "/")) {
      return path.slice(s.root.path.length + 1).split("/").length;
    }
  }
  return 0;
}
