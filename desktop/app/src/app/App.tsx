// App shell — composition only. State lives in service hooks
// (useBridge / useProviders / useWorkspace); features render it.
// Layer rule: app → widgets/features → services → shared. Nothing in
// features/widgets imports Tauri directly.
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { EditorView } from "../features/editor/EditorView";
const TerminalPanel = lazy(() => import("../features/terminal/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
import { activeStatus as gitActiveStatus, badgeCount as gitBadgeCount, gitStore } from "../features/git/gitStore";
import { Palette } from "../features/palette/Palette";
import { runsStore } from "../services/runsStore";
import { attentionStore } from "../services/attentionStore";
import { editorContextLabel, getEditorContext, subscribeEditorContext } from "../services/editorContext";
import { SettingsOverlay } from "../features/settings/SettingsOverlay";
import { Composer } from "../features/threads/Composer";
import { ThreadView } from "../features/threads/ThreadView";
import { ThreadsPanel } from "../features/threads/ThreadsPanel";
import { WorkspaceWelcome } from "../features/workspace/WorkspaceWelcome";
import { relLabel } from "../shared/format";
import type {
  BridgeMessage,
  BridgeStatus,
  CheckResult,
  GraphNode,
  PaletteItem,
  ThreadPin,
  View,
} from "../shared/types";
import * as api from "../services/tauri";
import { useBridge } from "../services/useBridge";
import { useProviders } from "../services/useProviders";
import { coerceProviderSelection } from "../features/providers/diagnose";
import { useWorkspace } from "../services/useWorkspace";
import { defaultTerminalHeight, maxTerminalHeight, usePersistedFlag } from "../shared/layout";
import { ActivityBar } from "../widgets/ActivityBar";
import { ErrorBoundary } from "../widgets/ErrorBoundary";
import { Header } from "../widgets/Header";
import { RightPanel } from "../widgets/RightPanel";
import { StatusBar } from "../widgets/StatusBar";
import { Toasts } from "../widgets/Toasts";
import { SearchView } from "../features/search/SearchView";
import { searchStore } from "../features/search/searchStore";
import { isShortcut } from "../shared/shortcuts";
import { loadSettings, updateSettings } from "../shared/settings";
import { plainError, toast } from "../shared/toast";

// Heavy views load on first open, not at startup: graph canvas,
// drawing engine, providers, git, runs and seeds stay out of the
// initial bundle so the app opens fast.
const GraphView = lazy(() => import("../features/graph/GraphView").then((m) => ({ default: m.GraphView })));
const DrawingView = lazy(() => import("../features/drawing/DrawingView").then((m) => ({ default: m.DrawingView })));
const GitView = lazy(() => import("../features/git/GitView").then((m) => ({ default: m.GitView })));
const ProvidersView = lazy(() => import("../features/providers/ProvidersView").then((m) => ({ default: m.ProvidersView })));
const RunsView = lazy(() => import("../features/runs/RunsView").then((m) => ({ default: m.RunsView })));
const SeedsView = lazy(() => import("../features/seeds/SeedsView").then((m) => ({ default: m.SeedsView })));
const ModelsView = lazy(() => import("../features/models/ModelsView").then((m) => ({ default: m.ModelsView })));
const UsageView = lazy(() => import("../features/usage/UsageView").then((m) => ({ default: m.UsageView })));
const EnginesView = lazy(() => import("../features/engines/EnginesView").then((m) => ({ default: m.EnginesView })));

function ViewLoading() {
  return (
    <div className="grid min-h-0 min-w-0 flex-1 place-items-center" aria-label="Loading view">
      <div className="w-[280px]">
        <div className="mb-3 text-center text-[12.5px] text-faint">Loading…</div>
        {[88, 72, 80, 58].map((w, i) => (
          <div key={i} className="mb-2 h-[10px] animate-pulse rounded bg-panel3" style={{ width: `${w}%` }} />
        ))}
      </div>
    </div>
  );
}

const NEW_THREAD = "__new__";

export default function App() {
  const bridge = useBridge();
  const providersSvc = useProviders();
  const ws = useWorkspace();

  const [view, setView] = useState<View>(() => {
    const views = ["threads", "graph", "editor", "drawing", "seeds", "runs", "providers", "git", "search", "models"] as View[];
    const h = window.location.hash.replace("#", "");
    if (views.includes(h as View)) return h as View;
    // Workbench restore: reopen where you left off (Settings → Workbench).
    if (loadSettings().restoreLastView) {
      const saved = localStorage.getItem("codeveen-view");
      if (saved && views.includes(saved as View)) return saved as View;
    }
    return "threads";
  });
  const [active, setActive] = useState<string>(NEW_THREAD);
  const [palette, setPalette] = useState(false);
  const [paletteCommandsOnly, setPaletteCommandsOnly] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("codeveen-drafts-v1") || "{}"); } catch { return {}; }
  });
  const [attachmentsByThread, setAttachmentsByThread] = useState<Record<string, string[]>>({});
  const [providerSel, setProviderSel] = useState<string>(() => {
    // Real CLIs only — legacy muse-bridge is not a selectable native agent.
    const saved = localStorage.getItem("codeveen-provider-sel");
    if (!saved || saved === "local" || saved === "muse-bridge") return "claude-code";
    return saved;
  });
  const [contextLabel, setContextLabel] = useState("");
  const [usageChip, setUsageChip] = useState<string | null>(null);
  useEffect(() => {
    const update = () => setContextLabel(editorContextLabel(getEditorContext()));
    update();
    return subscribeEditorContext(update);
  }, []);
  useEffect(() => {
    if (!api.isTauri) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const d = await api.usageDashboard();
        if (cancelled) return;
        const hot = d.hottest;
        if (hot?.used_percent != null) {
          setUsageChip(`${hot.label.split(" ")[0]} ${hot.used_percent.toFixed(0)}%`);
        } else {
          setUsageChip(d.summary.slice(0, 28) || "usage");
        }
      } catch {
        if (!cancelled) setUsageChip("usage");
      }
    };
    void tick();
    const iv = setInterval(() => void tick(), 90_000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, []);
  const [pin, setPin] = useState<ThreadPin | null>(null);
  const [model, setModel] = useState<string>(() => localStorage.getItem("codeveen-model") || "");
  const attnState = useSyncExternalStore(attentionStore.subscribe, attentionStore.getSnapshot);
  void attnState;
  const [defaultPerm, setDefaultPerm] = useState<"ask" | "auto">("auto");
  const rawPerm = active !== NEW_THREAD ? attentionStore.forThread(active)?.permission_mode : undefined;
  const permissionMode: "ask" | "auto" | "supervised" | "full" =
    rawPerm === "full" || rawPerm === "auto" || rawPerm === "ask"
      ? rawPerm
      : active === NEW_THREAD
        ? defaultPerm
        : "auto";
  const setPermissionMode = useCallback(async (mode: "ask" | "auto" | "supervised" | "full", confirmed: boolean) => {
    if (active === NEW_THREAD) {
      if (mode === "ask" || mode === "auto") setDefaultPerm(mode);
      return;
    }
    await api.threadPermissionSet(active, mode, confirmed).catch(() => {});
    void attentionStore.refresh();
  }, [active]);
  const [runModes, setRunModes] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("codeveen-runmode-v1") || "{}"); } catch { return {}; }
  });
  const runMode = runModes[active] === "plan" ? "plan" : "act";
  const setRunMode = useCallback((mode: "act" | "plan") => {
    setRunModes((prev) => {
      const next = { ...prev, [active]: mode };
      try { localStorage.setItem("codeveen-runmode-v1", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [active]);
  const [quitRuns, setQuitRuns] = useState<import("../shared/types").RunRecord[] | null>(null);
  const draft = draftsByThread[active] ?? "";
  const setDraft = useCallback((v: string) => {
    setDraftsByThread((prev) => {
      const next = { ...prev, [active]: v };
      try { localStorage.setItem("codeveen-drafts-v1", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [active]);
  const attachments = attachmentsByThread[active] ?? [];
  const setAttachments = useCallback((v: string[]) => {
    setAttachmentsByThread((prev) => ({ ...prev, [active]: v }));
  }, [active]);
  const [editorPath, setEditorPath] = useState<string | null>(null);
  const [terminalOpen, setTerminalOpen] = useState<boolean>(
    () => localStorage.getItem("codeveen-terminal-open") === "1",
  );
  const [terminalEverOpened, setTerminalEverOpened] = useState(false);
  const [terminalMaximized, setTerminalMaximized] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState<number>(() => {
    // Clamp on restore against THIS window: a height saved on a
    // taller screen must never trap the editor off-screen.
    const saved = Number(localStorage.getItem("codeveen-terminal-height"));
    if (saved >= 120) return Math.min(maxTerminalHeight(), saved);
    return defaultTerminalHeight();
  });
  const [sidebarCollapsed, setSidebarCollapsed] = usePersistedFlag("sidebar-collapsed");
  const [rightCollapsed, setRightCollapsed] = usePersistedFlag("right-collapsed");
  const [explorerCollapsed, setExplorerCollapsed] = usePersistedFlag("explorer-collapsed");
  const [gitCollapsed, setGitCollapsed] = usePersistedFlag("git-collapsed");
  // VS Code panel alignment: the terminal lives inside the editor
  // column only. It is rendered once into this host node (portal) and
  // the host is moved into whichever panel slot the active view
  // renders — so shells survive view switches and Ctrl+` hiding,
  // while the sidebar keeps full height and the status bar (a
  // separate full-width row below) is never covered or clipped.
  const [panelHost] = useState(() => {
    const d = document.createElement("div");
    d.className = "flex min-h-0 flex-col";
    return d;
  });
  const panelSlotEl = useRef<HTMLDivElement | null>(null);
  const attachPanel = useCallback(() => {
    const slot = panelSlotEl.current;
    if (slot && panelHost.parentElement !== slot) slot.appendChild(panelHost);
  }, [panelHost]);
  const panelSlotRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (el) {
        panelSlotEl.current = el;
        attachPanel();
      }
    },
    [attachPanel],
  );
  useEffect(() => {
    attachPanel();
  }, [attachPanel, terminalEverOpened, view]);
  useEffect(() => {
    panelHost.style.display = terminalOpen ? "" : "none";
    panelHost.style.height = terminalMaximized ? "100%" : "";
  }, [panelHost, terminalOpen, terminalMaximized]);
  // Keep the panel inside the window when it shrinks, always
  // leaving an editor strip visible above it.
  useEffect(() => {
    const clamp = () =>
      setTerminalHeight((h) => Math.max(96, Math.min(maxTerminalHeight(), h)));
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, []);
  const panelMaximized = terminalOpen && terminalMaximized;
  const [checks, setChecks] = useState<CheckResult | null>(null);
  const [checksRunning, setChecksRunning] = useState(false);
  const [bridgeCounts, setBridgeCounts] = useState<BridgeStatus | null>(null);
  const gitState = useSyncExternalStore(gitStore.subscribe, gitStore.getSnapshot);
  const gitActive = gitActiveStatus(gitState);
  const gitLabel = gitActive
    ? `${gitActive.name} · ${gitActive.branch ?? gitActive.head_short ?? ""} · ${gitActive.clean ? "clean" : `${gitActive.dirty_count} dirty`}`
    : null;
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const autotestOnce = useRef<Set<string>>(new Set());

  const activeThread = bridge.threads.find((t) => t.id === active);
  const chain = useMemo(
    () => (active === NEW_THREAD ? [] : bridge.chain(active)),
    [bridge, active],
  );

  // Keep a valid active thread once live data arrives.
  useEffect(() => {
    if (
      bridge.messages &&
      active !== NEW_THREAD &&
      !bridge.threads.some((t) => t.id === active) &&
      bridge.threads.length > 0
    ) {
      setActive(bridge.threads[0].id);
    }
  }, [bridge.messages, bridge.threads, active]);

  // Per-thread provider pin (SQLite via Rust; localStorage is cache only).
  useEffect(() => {
    if (!api.isTauri || active === NEW_THREAD) { setPin(null); return; }
    let dead = false;
    api.threadPinGet(active).then((p) => { if (!dead) setPin(p); }).catch(() => { if (!dead) setPin(null); });
    return () => { dead = true; };
  }, [active, bridge.messages]);

  const onPinChange = useCallback(async (provider: string) => {
    if (active === NEW_THREAD) return;
    try {
      const p = await api.threadPinSet(active, provider, model || undefined);
      setPin(p);
    } catch (e) {
      api.autotestLog(`pin-set-failed ${String(e)}`);
    }
  }, [active, model]);

  // Git follows the active thread's project.
  useEffect(() => {
    if (activeThread?.cwd) ws.loadGit(activeThread.cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeThread?.cwd]);

  // Git registry + runs store load once at startup.
  useEffect(() => {
    if (api.isTauri) {
      gitStore.loadAll();
      void runsStore.init();
      attentionStore.init();
    }
  }, []);

  // Graph loads when its view (or the right panel tab) needs it.
  useEffect(() => {
    if (view === "graph" && !ws.graph) ws.loadGraph();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  useEffect(() => {
    if (view === "editor") ws.loadFiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const openPalette = useCallback(
    (commandsOnly = false) => {
      ws.loadFiles();
      setPaletteCommandsOnly(commandsOnly);
      setPalette(true);
    },
    [ws],
  );

  const runChecks = useCallback(async () => {
    if (checksRunning) return;
    setChecksRunning(true);
    try {
      setChecks(await api.runChecks());
    } catch (e) {
      toast.error(`Checks could not run: ${plainError(e)}`);
      setChecks({
        ok: false,
        ran_at: new Date().toISOString(),
        steps: [{ name: "run_checks", ok: false, output: String(e), duration_ms: 0 }],
      });
    } finally {
      setChecksRunning(false);
    }
  }, [checksRunning]);

  const send = useCallback(async () => {
    const effective = pin ? pin.provider : providerSel;
    // Coding-provider sends carry the active editor file + selection
    // as context. The message text records what was attached; the file
    // rides normal attachment plumbing (inlined by the bridge, capped).
    const ctx = getEditorContext();
    let text = draft;
    let sendAttachments = attachments;
    if (ctx.path && effective !== "local") {
      if (!sendAttachments.includes(ctx.path)) sendAttachments = [...sendAttachments, ctx.path];
      const sel = ctx.selectionText.trim();
      text = `${draft}\n\n[context: ${ctx.path}${sel ? ` · selection L${ctx.selectionFromLine}–L${ctx.selectionToLine}` : ""}]${sel ? `\n\`\`\`\n${sel}\n\`\`\`` : ""}`;
    }
    const id = await bridge.send(text, {
      threadRoot: active === NEW_THREAD ? null : active,
      provider: effective === "local" ? "local" : effective,
      attachments: sendAttachments,
      model: model || undefined,
      permissionMode,
      runMode,
    });
    if (id) {
      setDraft("");
      setAttachments([]);
      if (active === NEW_THREAD) setActive(id);
      void runsStore.refreshHistory();
    }
  }, [bridge, draft, setDraft, active, providerSel, attachments, setAttachments, pin, model, permissionMode, runMode]);

  const forkFromMessage = useCallback((_m: BridgeMessage, idx: number) => {
    const slice = chain.slice(0, idx + 1);
    const summary = slice
      .map((item) => `User: ${item.text}${item.reply ? `\nAssistant: ${item.reply.slice(0, 1200)}` : ""}`)
      .join("\n\n");
    setView("threads");
    setActive(NEW_THREAD);
    setDraftsByThread((prev) => {
      const next = {
        ...prev,
        [NEW_THREAD]: `Forked context:\n${summary.slice(0, 4000)}\n\nNext question: `,
      };
      try { localStorage.setItem("codeveen-drafts-v1", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
    setTimeout(() => composerRef.current?.focus(), 40);
  }, [chain]);

  const retryMessage = useCallback(async (m: { text: string; thread_root: string | null; id: string }) => {
    const run = runsStore.forMessage(m.id);
    if (run && ["failed", "cancelled", "interrupted"].includes(run.status)) {
      await runsStore.retry(run.run_id);
      void bridge.reload();
      return;
    }
    const effective = pin ? pin.provider : providerSel;
    await bridge.send(m.text, {
      threadRoot: m.thread_root || m.id,
      provider: effective === "local" ? "local" : effective,
      attachments: [],
      model: model || undefined,
    });
  }, [bridge, pin, providerSel, model]);

  const newThread = useCallback(() => {
    setView("threads");
    setActive(NEW_THREAD);
    setTimeout(() => composerRef.current?.focus(), 30);
  }, []);

  const openFile = useCallback((path: string) => {
    setEditorPath(path);
    setView("editor");
  }, []);

  const openNode = useCallback(
    (node: GraphNode) => {
      if (node.kind === "thread" && node.thread_id) {
        setView("threads");
        setActive(node.thread_id);
      } else if (node.kind === "drawing") {
        setView("drawing");
      } else if (node.kind === "project") {
        setView("threads");
      } else if (node.path) {
        openFile(node.path);
      }
    },
    [openFile],
  );

  const testProvider = useCallback(
    async (id: string) => {
      const msgId = await bridge.send("Reply with exactly: OK", {
        threadRoot: null,
        provider: id,
        attachments: [],
      });
      if (msgId) {
        setSettingsOpen(false);
        setView("threads");
        setActive(msgId);
      }
    },
    [bridge],
  );

  const paletteItems: PaletteItem[] = useMemo(() => {
    const threadItems = bridge.threads.map((th) => ({
      kind: "thread" as const,
      label: th.title,
      hint: th.status,
      id: th.id,
    }));
    const fileItems = ws.files
      .filter(
        (f) =>
          !f.rel.includes("/autogenerated/") &&
          !f.rel.includes(".bak-") &&
          !f.rel.includes("node_modules/") &&
          !f.rel.endsWith(".toml") || f.rel === "Cargo.toml" || f.rel.endsWith("/Cargo.toml"),
      )
      .map((f) => ({
      kind: "file" as const,
      label: f.rel,
      hint: "file",
      path: f.path,
    }));
    const noteItems = ws.notes.map((n) => ({
      kind: "note" as const,
      label: relLabel(n.path),
      hint: "note",
      path: n.path,
    }));
    const workspaceItems: PaletteItem[] = (ws.workspace?.recents ?? [])
      .filter((r) => r.path !== ws.workspace?.current)
      .map((r) => ({
        kind: "action" as const,
        label: `Open workspace: ${r.path.split("/").filter(Boolean).pop()}`,
        hint: r.path,
        id: `workspace:${r.path}`,
      }));
    const actions: PaletteItem[] = [
      { kind: "action", label: "Search in files", hint: "Ctrl+Shift+F", id: "view:search" },
      { kind: "action", label: "Find in current file", hint: "Ctrl+F", id: "editor:find" },
      { kind: "action", label: "Find and replace in current file", hint: "Ctrl+H", id: "editor:replace" },
      { kind: "action", label: "Split editor right", hint: "Ctrl+\\", id: "editor:split" },
      { kind: "action", label: "Reopen closed tab", hint: "Ctrl+Shift+T", id: "editor:reopen" },
      { kind: "action", label: "New file", hint: "Ctrl+N", id: "editor:new-file" },
      { kind: "action", label: "Toggle word wrap", hint: "Alt+Z", id: "wrap" },
      { kind: "action", label: "Open Folder… (workspace)", hint: "File menu", id: "open-folder" },
      { kind: "action", label: "New thread", hint: "action", id: "new" },
      { kind: "action", label: "Open editor", hint: "view", id: "view:editor" },
      { kind: "action", label: "Open source control (git)", hint: "Ctrl+Shift+G", id: "view:git" },
      { kind: "action", label: "Open graph", hint: "view", id: "view:graph" },
      { kind: "action", label: "Open drawing canvas", hint: "view", id: "view:drawing" },
      { kind: "action", label: "Open seeds", hint: "view", id: "view:seeds" },
      { kind: "action", label: "Open runs", hint: "view", id: "view:runs" },
      { kind: "action", label: "Open providers (tools, MCP, models, skills)", hint: "view", id: "view:providers" },
      { kind: "action", label: "Open models & trust tiers", hint: "view", id: "view:models" },
      { kind: "action", label: "Run checks (tsc + cargo)", hint: "action", id: "checks" },
      { kind: "action", label: "Toggle terminal", hint: "Ctrl+`", id: "terminal" },
      { kind: "action", label: "Settings: auto save, editor, providers", hint: "Ctrl+,", id: "settings" },
      { kind: "action", label: "Keyboard shortcuts", hint: "map", id: "shortcuts" },
      { kind: "action", label: "Refresh bridge", hint: "action", id: "refresh" },
    ];
    return [...threadItems, ...fileItems, ...noteItems, ...workspaceItems, ...actions];
  }, [bridge.threads, ws.files, ws.notes, ws.workspace]);

  const onPaletteSelect = useCallback(
    (it: PaletteItem) => {
      if (it.kind === "thread" && it.id) {
        setView("threads");
        setActive(it.id);
      } else if ((it.kind === "file" || it.kind === "note") && it.path) {
        openFile(it.path);
      } else if (it.id === "new") newThread();
      else if (it.id === "settings") setSettingsOpen(true);
      else if (it.id === "refresh") {
        bridge.reload();
        ws.loadFiles();
        ws.loadGraph();
      } else if (it.id === "checks") runChecks();
      else if (it.id === "terminal") setTerminalOpen((o) => !o);
      else if (it.id === "shortcuts") {
        setSettingsOpen(true);
        setTimeout(() => window.dispatchEvent(new CustomEvent("codeveen-settings-shortcuts")), 80);
      } else if (it.id === "wrap") {
        updateSettings({ wordWrap: !loadSettings().wordWrap });
        toast.info(`Word wrap ${loadSettings().wordWrap ? "on" : "off"}.`);
      } else if (it.id?.startsWith("editor:")) {
        setView("editor");
        const cmd = it.id.slice(7);
        setTimeout(
          () => window.dispatchEvent(new CustomEvent("codeveen-editor-command", { detail: { cmd } })),
          60,
        );
      }
      else if (it.id === "open-folder") ws.openFolder();
      else if (it.id?.startsWith("workspace:")) ws.switchWorkspace(it.id.slice(10));
      else if (it.id?.startsWith("view:")) setView(it.id.slice(5) as View);
    },
    [openFile, newThread, bridge, ws, runChecks],
  );

  // Switching workspace closes the editor file from the old root.
  useEffect(() => {
    const onWsChanged = () => setEditorPath(null);
    window.addEventListener("codeveen-workspace-changed", onWsChanged);
    return () => window.removeEventListener("codeveen-workspace-changed", onWsChanged);
  }, []);

  // Keyboard: global bindings live in shared/shortcuts.ts (the same
  // registry the Keyboard Shortcuts map renders).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isShortcut(e, "palette-commands")) {
        e.preventDefault();
        openPalette(true);
      } else if (isShortcut(e, "palette") || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p" && !e.shiftKey)) {
        e.preventDefault();
        openPalette(false);
      } else if (isShortcut(e, "search")) {
        e.preventDefault();
        setView("search");
      } else if (isShortcut(e, "search-next")) {
        if (searchStore.step(1)) {
          e.preventDefault();
          setView("editor");
        }
      } else if (isShortcut(e, "search-prev")) {
        if (searchStore.step(-1)) {
          e.preventDefault();
          setView("editor");
        }
      } else if (isShortcut(e, "settings")) {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (isShortcut(e, "git")) {
        e.preventDefault();
        setView("git");
      } else if (isShortcut(e, "terminal")) {
        e.preventDefault();
        setTerminalOpen((o) => !o);
      } else if (isShortcut(e, "right-panel")) {
        e.preventDefault();
        setRightCollapsed((c) => !c);
      } else if (isShortcut(e, "sidebar")) {
        e.preventDefault();
        if (view === "editor") setExplorerCollapsed((c) => !c);
        else if (view === "git") setGitCollapsed((c) => !c);
        else setSidebarCollapsed((c) => !c);
      }
    };
    const onOpenSettings = () => setSettingsOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("codeveen-open-settings", onOpenSettings);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("codeveen-open-settings", onOpenSettings);
    };
  }, [openPalette, view, setSidebarCollapsed, setRightCollapsed, setExplorerCollapsed, setGitCollapsed]);

  useEffect(() => {
    localStorage.setItem("codeveen-provider-sel", providerSel);
  }, [providerSel]);

  /*
   * A saved provider can outlive its install. You connect OpenCode, later
   * remove the binary (or restore this config on another machine), and the
   * remembered selection still points at an id with no option behind it.
   * A native <select> whose value is not among its options keeps the stale
   * value but *renders the first option*, so the composer could show the
   * wrong label while the message still went to the dead provider. That is
   * the provider-wiring failure the audit found most often in the wild.
   *
   * Coerce the selection to a target that actually exists, and say why —
   * silently changing it would be its own lie.
   */
  const selectableIds = useMemo(
    () => new Set(providersSvc.selectable.map((p) => p.id)),
    [providersSvc.selectable],
  );
  const providersScanned = providersSvc.allProviders.length > 0;
  useEffect(() => {
    if (!api.isTauri || !providersScanned) return;
    const fixed = coerceProviderSelection(providerSel, selectableIds);
    if (!fixed.changed) return;
    const info = providersSvc.allProviders.find((p) => p.id === providerSel);
    const why = info
      ? info.status === "not-found"
        ? `${info.name} is no longer installed on this PC`
        : `${info.name} is not available right now`
      : "That provider no longer exists";
    setProviderSel(fixed.id);
    const fallbackName =
      providersSvc.selectable.find((p) => p.id === fixed.id)?.name ?? fixed.id;
    toast.info(`${why}. Switched to ${fallbackName} — reinstall the old one and select it again in Providers.`);
  }, [providerSel, selectableIds, providersScanned, providersSvc.allProviders, providersSvc.selectable, setProviderSel]);

  useEffect(() => {
    try {
      localStorage.setItem("codeveen-view", view);
    } catch {
      // ignore
    }
  }, [view]);
  useEffect(() => {
    void api.windowRestoreState();
    return api.windowWatchState();
  }, []);
  useEffect(() => {
    localStorage.setItem("codeveen-terminal-open", terminalOpen ? "1" : "0");
    if (terminalOpen) setTerminalEverOpened(true);
  }, [terminalOpen]);
  // Quit-confirm: closing with active runs asks first (Round 2).
  useEffect(() => {
    if (!api.isTauri) return;
    let dispose: (() => void) | undefined;
    void api.windowOnCloseRequested((e) => {
      void (async () => {
        const runs = await api.appActiveRuns().catch(() => []);
        if (runs.length > 0) {
          e.preventDefault();
          setQuitRuns(runs);
        }
      })();
    }).then((d) => { dispose = d; });
    return () => dispose?.();
  }, []);
  useEffect(() => {
    const onStorageSync = () => {
      const savedProv = localStorage.getItem("codeveen-provider-sel");
      const savedModel = localStorage.getItem("codeveen-model");
      if (savedProv) setProviderSel(savedProv);
      if (savedModel !== null) setModel(savedModel);
    };
    window.addEventListener("codeveen-providers-changed", onStorageSync);
    return () => window.removeEventListener("codeveen-providers-changed", onStorageSync);
  }, []);
  useEffect(() => {
    localStorage.setItem("codeveen-terminal-height", String(terminalHeight));
  }, [terminalHeight]);

  // First-render timestamp for startup measurement (Rust drops the
  // line unless CODEVEEN_AUTOTEST is set).
  useEffect(() => {
    api.autotestLog(`app-first-render-ms ${Math.round(performance.now())}`);
  }, []);

  // ---- dev-only autotest harness (lazy-loaded outside prod bundles) ----
  // The import lives INSIDE an `import.meta.env.DEV` block on purpose. Vite
  // replaces that with `false` at build time, so the whole block — including
  // the dynamic import — is dropped and no harness chunk is emitted. An
  // early-return guard (`if (!DEV) return;`) was not enough: rolldown still
  // emitted the 37 kB chunk even though nothing imported it.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    if (!api.isTauri) return;
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void import("../services/autotestHarness").then(({ attachAutotestListeners }) => {
      // No cancelled-guard here: under HMR churn the import can
      // resolve after a strict-mode cleanup, and skipping the attach
      // then leaves the harness dead for the whole session. Attach
      // is idempotent (autotestOnce guards scenario re-runs).
      void cancelled;
      try {
        dispose = attachAutotestListeners({
        autotestOnce,
        bridge,
        ws,
        setView,
        setActive,
        setPalette,
        setSettingsOpen,
        setTerminalOpen,
        setProviderSel,
          openFile,
        });
      } catch (e) {
        api.autotestLog("harness-attach-threw " + String(e));
        return;
      }
      api.autotestLog("harness-attached");
    }).catch((e) => api.autotestLog("harness-import-failed " + String(e)));
    return () => {
      cancelled = true;
      dispose?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const error = bridge.error || providersSvc.error || ws.workspaceError;
  const currentSidebarCollapsed =
    view === "editor" ? explorerCollapsed : view === "git" ? gitCollapsed : sidebarCollapsed;
  const toggleActiveSidebar = () => {
    if (view === "editor") setExplorerCollapsed((c) => !c);
    else if (view === "git") setGitCollapsed((c) => !c);
    else setSidebarCollapsed((c) => !c);
  };
  // Pure "waiting on you" — approvals + questions only (not running agents).
  const inboxAttentionBadge = attnState.approvals.length + attnState.questions.length;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg text-[13px] leading-normal">
      <Header
        projectCwd={ws.projectCwd}
        git={ws.git}
        onOpenPalette={openPalette}
        workspace={ws.workspace}
        onPickWorkspace={ws.switchWorkspace}
        onOpenFolder={ws.openFolder}
        onSetNotes={ws.setNotesFolder}
        sidebarOpen={!currentSidebarCollapsed}
        onToggleSidebar={toggleActiveSidebar}
        terminalOpen={terminalOpen}
        onToggleTerminal={() => setTerminalOpen((o) => !o)}
        rightPanelOpen={view === "threads" ? !rightCollapsed : undefined}
        onToggleRightPanel={view === "threads" ? () => setRightCollapsed((c) => !c) : undefined}
      />

      {error && (
        <div className="flex items-center gap-2 border-b border-red/30 bg-red/10 px-4 py-1.5 text-[12px] text-red">
          {error}
          <button
            onClick={() => {
              bridge.reload();
              providersSvc.refresh();
            }}
            className="ml-auto rounded-[6px] border border-red/40 px-2 py-0.5 text-[11px]"
          >
            Retry
          </button>
        </div>
      )}

      {ws.workspaceLoaded && api.isTauri && !ws.workspace?.current ? (
        <WorkspaceWelcome
          workspace={ws.workspace}
          error={ws.workspaceError}
          onOpenFolder={ws.openFolder}
          onPick={ws.switchWorkspace}
        />
      ) : (
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <ActivityBar
          view={view}
          setView={setView}
          onToggleSidebar={toggleActiveSidebar}
          activeCount={inboxAttentionBadge}
          gitBadge={gitBadgeCount(gitState)}
          onOpenSettings={async () => {
            setBridgeCounts(await api.bridgeStatus().catch(() => null));
            setSettingsOpen(true);
          }}
        />

        <Suspense fallback={<ViewLoading />}>
        <ErrorBoundary key={view} label={view[0].toUpperCase() + view.slice(1)}>
        {view === "threads" && (
          <>
            <ThreadsPanel
              threads={bridge.threads}
              active={active}
              onSelect={setActive}
              onNew={newThread}
              collapsed={sidebarCollapsed}
              onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
            />
            <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <main className={`flex min-h-0 min-w-0 flex-1 flex-col bg-bg ${panelMaximized ? "hidden" : ""}`}>
              <ThreadView
                onRetryMessage={(m) => void retryMessage(m)}
                onForkFromMessage={forkFromMessage}
                onConnectProvider={() => setView("providers")}
                onPickPrompt={(text) => {
                  setDraft(text);
                  setTimeout(() => composerRef.current?.focus(), 20);
                }}
                title={active === NEW_THREAD ? "New thread" : activeThread?.title || "Threads"}
                live={bridge.live}
                isNew={active === NEW_THREAD}
                chain={chain}
                checks={checks}
                checksRunning={checksRunning}
                onRunChecks={runChecks}
                onDismissChecks={() => setChecks(null)}
              />
              <Composer
                draft={draft}
                setDraft={setDraft}
                sending={bridge.sending}
                onSend={send}
                providers={providersSvc.selectable}
                providerSel={providerSel}
                pin={pin}
                onPinChange={(p) => void onPinChange(p)}
                auth={providersSvc.authMap}
                sendError={bridge.sendError}
                onConnectProvider={() => setView("providers")}
                model={model}
                setModel={(v) => { setModel(v); localStorage.setItem("codeveen-model", v); }}
                permissionMode={permissionMode}
                setPermissionMode={setPermissionMode}
                threadRoot={active === NEW_THREAD ? null : active}
                projectCwd={ws.projectCwd}
                runMode={runMode}
                setRunMode={setRunMode}
                contextLabel={contextLabel}
                setProviderSel={setProviderSel}
                files={ws.files}
                onLoadFiles={ws.loadFiles}
                attachments={attachments}
                setAttachments={setAttachments}
                rishi={ws.rishi}
                onOpenDrawing={() => setView("drawing")}
                textareaRef={composerRef}
              />
            </main>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
            </div>
            <RightPanel
              collapsed={rightCollapsed}
              onToggleCollapse={() => setRightCollapsed((c) => !c)}
              projectCwd={ws.projectCwd}
              activeThreadId={active === NEW_THREAD ? null : active}
              providers={providersSvc.allProviders}
              authMap={providersSvc.authMap}
              onOpenProviders={() => setView("providers")}
              graph={ws.graph}
              onLoadGraph={ws.loadGraph}
              onOpenGraph={() => setView("graph")}
              onOpenNode={openNode}
              notes={ws.notes}
              onLoadFiles={ws.loadFiles}
              onOpenFile={openFile}
              onOpenRuns={() => setView("runs")}
              onOpenThread={(id) => {
                setView("threads");
                setActive(id);
              }}
            />
          </>
        )}

        {view === "graph" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`relative flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <GraphView
                data={ws.graph}
                loading={ws.loading}
                onRefresh={ws.loadGraph}
                onOpenNode={openNode}
              />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "editor" && (
          <EditorView
            explorerCollapsed={explorerCollapsed}
            onToggleExplorer={() => setExplorerCollapsed((c) => !c)}
            projectTree={ws.projectTree}
            notesTree={ws.notesTree}
            openPath={editorPath}
            onOpenPath={setEditorPath}
            onRefresh={ws.loadFiles}
            panelSlotRef={panelSlotRef}
            panelMaximized={panelMaximized}
          />
        )}

        {view === "git" && (
          <GitView
            panelSlotRef={panelSlotRef}
            panelMaximized={panelMaximized}
            gitCollapsed={gitCollapsed}
            onToggleGit={() => setGitCollapsed((c) => !c)}
          />
        )}

        {view === "drawing" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <DrawingView
                files={ws.files}
                threads={bridge.threads}
                graph={ws.graph}
                onLoadFiles={ws.loadFiles}
                onLoadGraph={ws.loadGraph}
                onOpenFile={openFile}
                onOpenThread={(id) => {
                  setView("threads");
                  setActive(id);
                }}
                onAskAgent={async (promptText, linkedFiles) => {
                  const id = await bridge.send(promptText, {
                    threadRoot: null,
                    provider: providerSel || "claude-code",
                    attachments: linkedFiles,
                    permissionMode,
                  });
                  if (id) {
                    setView("threads");
                    setActive(id);
                    void runsStore.refreshHistory();
                  }
                }}
                onSendToThread={(promptText, linkedFiles) => {
                  setView("threads");
                  setActive(NEW_THREAD);
                  setDraftsByThread((prev) => {
                    const next = { ...prev, [NEW_THREAD]: promptText };
                    try { localStorage.setItem("codeveen-drafts-v1", JSON.stringify(next)); } catch { /* ignore */ }
                    return next;
                  });
                  if (linkedFiles.length > 0) {
                    setAttachmentsByThread((prev) => ({ ...prev, [NEW_THREAD]: linkedFiles }));
                  }
                  setTimeout(() => composerRef.current?.focus(), 40);
                }}
              />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "seeds" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <SeedsView
                onGrown={(threadId) => {
                  bridge.reload();
                  setView("threads");
                  setActive(threadId);
                }}
              />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "providers" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <ProvidersView />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "runs" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <RunsView
                checks={checks}
                checksRunning={checksRunning}
                onRunChecks={runChecks}
                onOpenThread={(rootId) => {
                  setView("threads");
                  setActive(rootId);
                }}
              />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "usage" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <UsageView />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}
        {view === "engines" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <EnginesView />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "models" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <ModelsView />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}

        {view === "search" && (
          <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
              <SearchView onOpenInEditor={() => setView("editor")} />
            </div>
            <div
              ref={panelSlotRef}
              className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"}
            />
          </div>
        )}
        </ErrorBoundary>
        </Suspense>
      </div>
      )}

      {/* The panel itself renders into panelHost; the host node sits
          in the active view's panel slot (editor column only), never
          as a full-width row above the status bar. */}
      {terminalEverOpened &&
        createPortal(
          <Suspense fallback={null}>
          <TerminalPanel
            cwd={ws.projectCwd}
            height={terminalHeight}
            onResizeHeight={setTerminalHeight}
            onRestoreHeight={(h) => {
              setTerminalMaximized(false);
              setTerminalHeight(h);
            }}
            onClose={() => setTerminalOpen(false)}
            maximized={terminalMaximized}
            onToggleMaximize={() => setTerminalMaximized((m) => !m)}
            visible={terminalOpen}
          />
          </Suspense>,
          panelHost,
        )}

      <StatusBar
        watching={bridge.watching}
        live={bridge.live}
        projectCwd={ws.projectCwd}
        git={ws.git}
        threads={bridge.threads}
        activeThread={activeThread}
        isNew={active === NEW_THREAD}
        view={view}
        rishi={ws.rishi}
        checks={checks}
        terminalOpen={terminalOpen}
        onToggleTerminal={() => setTerminalOpen((o) => !o)}
        workspace={ws.workspace}
        onPickWorkspace={ws.switchWorkspace}
        onOpenFolder={ws.openFolder}
        onSetNotes={ws.setNotesFolder}
        gitLabel={gitLabel}
        onOpenGit={() => setView("git")}
        onOpenRuns={() => setView("runs")}
        onOpenUsage={() => setView("usage")}
        usageLabel={usageChip}
        waitingCount={inboxAttentionBadge}
        onOpenWaiting={() => {
          setView("threads");
          setSidebarCollapsed(false);
        }}
      />

      <Palette
        open={palette}
        close={() => setPalette(false)}
        items={paletteItems}
        onSelect={onPaletteSelect}
        commandsOnly={paletteCommandsOnly}
      />
      <Toasts />
      {quitRuns && (
        <div data-testid="quit-dialog" className="fixed inset-0 z-[90] grid place-items-center bg-black/60 backdrop-blur-sm">
          <div className="w-[440px] max-w-[92vw] rounded-[14px] border border-line2 bg-panel2 px-5 py-4 shadow-2xl">
            <div className="text-[14px] font-semibold">Quit CodeVeen?</div>
            <div className="mt-1 text-[12.5px] text-muted">
              {quitRuns.length} run{quitRuns.length > 1 ? "s are" : " is"} still active. Quitting stops {quitRuns.length > 1 ? "them" : "it"} — partial output is kept, and anything waiting on your approval stays saved for next launch.
            </div>
            <div className="mt-2.5 flex max-h-[160px] flex-col gap-1 overflow-y-auto">
              {quitRuns.map((r) => (
                <div key={r.run_id} className="flex items-center gap-2 rounded-[8px] border border-line bg-panel px-2.5 py-1.5 text-[11.5px]">
                  <span className="pulse-dot h-[7px] w-[7px] flex-none rounded-full bg-amber" />
                  <span className="font-semibold">{r.provider}</span>
                  <span className="text-faint">{r.status}</span>
                  <span className="min-w-0 flex-1 truncate text-muted">{r.prompt}</span>
                </div>
              ))}
            </div>
            <div className="mt-3.5 flex justify-end gap-1.5">
              <button
                data-testid="quit-cancel"
                onClick={() => setQuitRuns(null)}
                className="rounded-[8px] border border-line px-3 py-1.5 text-[12px] font-semibold text-muted hover:text-ink"
              >
                Keep working
              </button>
              <button
                data-testid="quit-anyway"
                onClick={() => void api.appQuit()}
                className="rounded-[8px] border border-red/45 bg-red/10 px-3 py-1.5 text-[12px] font-semibold text-red"
              >
                Quit anyway
              </button>
            </div>
          </div>
        </div>
      )}

      <SettingsOverlay
        open={settingsOpen}
        close={() => setSettingsOpen(false)}
        providers={providersSvc.providers}
        onToggle={providersSvc.toggle}
        onTestProvider={testProvider}
        status={bridgeCounts}
        onToggleWatcher={async () => {
          const w = await api.setWatcher(!bridge.watching).catch(() => bridge.watching);
          bridge.setWatching(w);
          setBridgeCounts(await api.bridgeStatus().catch(() => null));
        }}
        onRefreshProviders={providersSvc.refresh}
      />
    </div>
  );
}
