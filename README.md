# CodeVeen

CodeVeen is a desktop workspace where coding agents you already use —
Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Aider — work in
one place: threads, a code editor, git, terminal, memory graph, and
permission prompts that come back to you before an agent acts.

![CodeVeen](docs/assets/codeveen.png)

## How providers connect

CodeVeen does not hold your provider accounts. Each provider connects
through its own official sign-in (its CLI's `login` / `auth login`
flow), started by you inside CodeVeen. CodeVeen records only that you
granted it — it never reads another app's sign-in files or tokens, and
it never shows a provider as connected until you connect it here.
API keys you paste for model endpoints are stored in your OS keyring
and shown once, never again.

Plugins and MCP servers are connections, not listings: you connect a
server, and the agent calls it when it needs it.

## Status

Early, actively developed (v0.2.0). The desktop app builds and its
test suites pass; provider flows are being hardened in the open.
Expect rough edges. Linux is the primary platform today.

## Run from source

Prerequisites: Node 20+, Rust stable, and the Tauri 2 system
dependencies for your OS (see https://v2.tauri.app/start/prerequisites/).

```sh
cd desktop/app
npm install
npm run tauri dev
```

Checks:

```sh
npm run check   # drift + UI tokens + tsc
npm test        # frontend unit tests
cd src-tauri && cargo test
```

## Layout

- `desktop/app/src` — React/TypeScript UI (shared → services →
  entities/features → widgets → app)
- `desktop/app/src-tauri/src` — Rust core: providers, runs, safety,
  memory, MCP server, git, terminal
- `docs/ARCHITECTURE.md` — architecture notes

## Licence

MIT — see [LICENSE](LICENSE).
