# CodeVeen Desktop — Architecture (0.2, 8 Dec 2026)

Real-fix rebuild: the 752-line `App.tsx` god file and 477-line `lib.rs`
monolith are gone. Every feature is a module with one job, every UI
control is wired to real state, and fake data (hardcoded graph, run
log, "Rishi listening", provider toggles that did nothing) was removed.

## Patterns stolen from real repos

- **microsoft/vscode** — strict layers, imports point down only:
  `base → platform (services) → editor → workbench`.
  CodeVeen: `shared → services → entities/features → widgets → app`.
  Only `src/services/tauri.ts` may import `@tauri-apps/*` (VS Code's
  platform-service rule). Editor = model/view split (buffers with
  dirty drafts survive file switches, like VS Code).
- **continuedev/continue** — provider abstraction + typed protocol
  between UI, core and hosts. CodeVeen: `src/shared/types.ts` mirrors
  `src-tauri/src/models.rs`; the provider registry
  (`src-tauri/src/providers.rs`) is the only place vendors are named.
  Tools definitions (Tauri commands) are split from implementations
  (service modules), like Continue's tools/definitions vs callTool.
- **tauri-apps/tauri** — commands in modules, `AppManifest` permissions
  in build.rs, capabilities per command, restrictive CSP (was `null`).
- **Obsidian** — plain files on disk (notes/drawings/seeds are files,
  no lock-in), graph of nodes/edges with a local-graph mode.

## Frontend layers (`desktop/app/src/`)

| Layer | Folder | Rule |
|---|---|---|
| base | `shared/` | types, format, icons, markdown. Imports nothing above. |
| platform | `services/` | `tauri.ts` (only IPC), hooks `useBridge`, `useProviders`, `useWorkspace`. |
| entities | `entities/` | pure domain logic (thread grouping/continuity). |
| features | `features/` | threads, editor, graph, drawing, seeds, runs, palette, settings. |
| workbench | `widgets/` + `app/` | ActivityBar, Header, RightPanel, StatusBar; `app/App.tsx` composes only. |

## Rust core (`desktop/app/src-tauri/src/`)

`lib.rs` is wiring only. Modules: `bridge` (file protocol + thread
continuity + provider dispatch), `providers` (registry, timeout-safe
CLI runs, persisted enable state), `files` (allowlisted atomic
read/write), `graph` (imports/wikilinks/mentions), `git` (.git/HEAD
parsing + subrepo scan), `checks` (tsc + cargo), `seeds`, `drawings`,
`heyrishi`, `watcher`, `paths`, `timeutil`, `models`, `autotest`.

## Feature truth table (what is real now)

- Threads: replies stay in-thread (`thread_root`); Team filter = threads
  from VS Code/terminal/voice/other Muses; send errors surface in UI.
- Providers: Connect persists to `~/.config/codeveen/providers.json`;
  composer selection really routes — Claude Code `-p`, Codex `exec`,
  OpenCode `run`, Antigravity `agy -p` — answers land in the thread.
  Settings has a real Test button per provider.
- Editor: real editing — line numbers, dirty buffers, Ctrl+S atomic
  save, revert, find, wrap. Writes are allowlisted to project/notes.
- Graph: real nodes/edges from imports, [[wikilinks]], thread mentions.
  Click opens the file/thread. Local-graph mode = one node's neighbors.
- Drawing: pen/box/arrow/text/erase, saved JSON in `drawings/`, SVG export.
- Seeds: persisted, grow into real bridge threads.
- Runs: real run log from bridge messages + checks history.
- Run checks: runs `tsc --noEmit` + `cargo check`, shows output.
- Header/status: real git (branch + dirty, subrepos for the root),
  real HeyRishi service state, real window controls.
- Attach: composer attaches real files; provider runs include contents,
  bridge runs carry the paths in message context.

## Rules for future code

1. No file over ~300 lines. Split before it grows.
2. No `invoke`/`listen` outside `services/tauri.ts`.
3. No fake UI: a control ships only when its backend is real; label
   preview states honestly.
4. New capability = new Rust module + manifest entry + capability +
   typed wrapper in `services/tauri.ts` + feature folder.
5. Verify with Run checks (tsc + cargo) and the autotest `arch` mode
   (`CODEVEEN_AUTOTEST=arch`, logs to /tmp/codeveen-autotest.log).
