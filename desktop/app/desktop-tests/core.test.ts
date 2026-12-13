import assert from "node:assert/strict";
import test from "node:test";
import { buildThreads, chainFor, isTeamThread } from "../src/entities/thread";
import { isValidFindRegex, pasteToFindQuery } from "../src/features/editor/findUtils";
import { mruRing, nextInRing, pruneRecent, touchRecent } from "../src/features/editor/mru";
import { isShortcut } from "../src/shared/shortcuts";
import { parseDrawing, defaultDoc } from "../src/features/drawing/convert";
import { createNode } from "../src/features/drawing/engine/doc";
import { designToMermaid } from "../src/features/drawing/engine/mermaid";
import { flipNodes } from "../src/features/drawing/engine/selection";
import { buildLedger, ledgerToCsv } from "../src/features/runs/ledger";
import { filterWorkflowPacks } from "../src/features/workflows/packs";
import { evaluateLicense, inferPlanFromProduct, type LicenseRecord } from "../src/shared/licenseCore";
import { firstLine, fuzzyScore, fmtBytes } from "../src/shared/format";
import type { BridgeMessage, RunRecord } from "../src/shared/types";

function msg(overrides: Partial<BridgeMessage>): BridgeMessage {
  return {
    id: "20261209100000-aaaa1111",
    text: "Hello",
    ts: "2026-12-09T10:00:00Z",
    source: "desktop",
    status: "done",
    cwd: "/tmp/proj",
    reply: "Hi there",
    live_status: null,
    interruption_of: null,
    thread_root: null,
    provider: "claude-code",
    error: null,
    run_id: null,
    model: null,
    exit_code: null,
    ...overrides,
  };
}

test("buildThreads groups replies, derives failed/working status, and flags team sources", () => {
  const root = msg({ id: "20261209100000-0001", text: "First question", source: "desktop" });
  const follow = msg({
    id: "20261209100100-0002",
    thread_root: root.id,
    text: "Follow up",
    source: "terminal",
    status: "failed",
    reply: null,
  });
  const other = msg({ id: "20261209100200-0003", text: "Other thread", status: "done" });

  const threads = buildThreads([follow, other, root]);
  assert.equal(threads.length, 2);
  assert.equal(threads[0].id, root.id);
  assert.equal(threads[0].status, "failed");
  assert.equal(threads[0].count, 2);
  assert.equal(isTeamThread(threads[0]), true);
  assert.equal(isTeamThread(threads[1]), false);

  const chain = chainFor([follow, root, other], root.id);
  assert.deepEqual(
    chain.map((m) => m.id),
    [root.id, follow.id],
  );
});

test("drawing parseDrawing preserves linked nodes and converts legacy shapes", () => {
  const doc = defaultDoc("arch");
  const node = createNode("rect", 10, 20, 180, 70, "Auth");
  node.link = { kind: "file", target: "/tmp/proj/auth.ts", label: "auth.ts" };
  doc.pages[0].frames[0].nodes.push(node);

  const parsed = parseDrawing("arch", JSON.stringify(doc));
  assert.equal(parsed.pages[0].frames[0].nodes.length, 1);
  assert.deepEqual(parsed.pages[0].frames[0].nodes[0].link, node.link);

  const legacy = parseDrawing(
    "legacy",
    JSON.stringify({ shapes: [{ id: "s1", kind: "box", color: "#e45a3a", x: 0, y: 0, w: 120, h: 60 }] }),
  );
  assert.equal(legacy.pages[0].frames[0].nodes.length, 1);
  assert.equal(legacy.pages[0].frames[0].nodes[0].type, "rect");
});

test("format helpers handle truncation, fuzzy matching, and bytes", () => {
  assert.equal(firstLine("\n\n   Hello world   \nsecond", 8), "Hello w…");
  assert.ok(fuzzyScore("app", "App.tsx") > fuzzyScore("atx", "App.tsx"));
  assert.equal(fuzzyScore("zzz", "App.tsx"), -1);
  assert.equal(fmtBytes(512), "512 B");
  assert.equal(fmtBytes(2048), "2.0 KB");
});

// ---- provider wiring: the largest real-world defect category ----

import {
  actionableFindings,
  coerceProviderSelection,
  diagnoseProvider,
} from "../src/features/providers/diagnose";
import type { ApiCheckResult, ProviderAuth, ProviderInfo } from "../src/shared/types";

function pinfo(overrides: Partial<ProviderInfo> = {}): ProviderInfo {
  return {
    id: "opencode",
    name: "OpenCode",
    kind: "cli",
    detail: "",
    version: "1.0.0",
    status: "connected",
    connected: true,
    models: [],
    builtin: true,
    has_key: false,
    key_hint: "",
    endpoint_kind: "",
    header_names: [],
    auth_method: "CLI sign-in",
    ...overrides,
  };
}

function pauth(overrides: Partial<ProviderAuth> = {}): ProviderAuth {
  return {
    id: "opencode",
    state: "authenticated",
    account: "",
    method: "OAuth",
    detail: "",
    checked_at: "2026-12-10T00:00:00Z",
    ...overrides,
  };
}

function pcheck(overrides: Partial<ApiCheckResult> = {}): ApiCheckResult {
  return {
    id: "ep",
    ok: true,
    status: "ok",
    http_status: 200,
    latency_ms: 120,
    models: [],
    preview: "",
    detail: "",
    checked_at: "2026-12-10T00:00:00Z",
    ...overrides,
  };
}

test("a granted provider whose binary is gone is reported, not rendered as usable", () => {
  // This is the exact live state on this machine: opencode stays in
  // providers.json "granted", but no binary exists. The composer used to
  // display Muse while sending to opencode.
  const p = pinfo({ status: "not-found", connected: true });
  const findings = diagnoseProvider(p, pauth({ state: "not-installed" }), undefined);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].level, "bad");
  assert.ok(/not on this PC/.test(findings[0].title));
  assert.ok(/install/i.test(findings[0].fix ?? ""));

  const fixed = coerceProviderSelection("opencode", ["claude-code", "codex"]);
  assert.deepEqual(fixed, { id: "claude-code", changed: true });
});

test("a legal selection is left exactly as saved", () => {
  assert.deepEqual(coerceProviderSelection("claude-code", ["claude-code", "codex"]), {
    id: "claude-code",
    changed: false,
  });
  // Legacy muse/local selections coerce to Claude Code.
  assert.deepEqual(coerceProviderSelection("local", ["claude-code"]), { id: "claude-code", changed: true });
  assert.deepEqual(coerceProviderSelection("muse-bridge", ["claude-code"]), { id: "claude-code", changed: true });
});

test("diagnosis names the four wiring failures in plain words", () => {
  const notSignedIn = diagnoseProvider(pinfo(), pauth({ state: "not-authenticated" }), undefined);
  assert.ok(/not signed in/i.test(notSignedIn[0].title));

  const offline = diagnoseProvider(pinfo(), pauth({ state: "unreachable", detail: "DNS" }), undefined);
  assert.ok(/cannot reach/i.test(offline[0].title));
  assert.equal(offline[0].fix, "DNS");

  const ep = pinfo({ id: "ep", name: "Endpoint", kind: "model-endpoint", status: "detected", detail: "https://api.x.dev/v1", has_key: true });
  const badKey = diagnoseProvider(ep, pauth({ id: "ep", state: "reachable" }), pcheck({ id: "ep", ok: false, status: "auth-failed", http_status: 401 }));
  assert.ok(/rejected the API key/i.test(badKey[0].title));

  const badModel = diagnoseProvider(ep, pauth({ id: "ep", state: "reachable" }), pcheck({ id: "ep", ok: false, status: "error", http_status: 400 }));
  assert.ok(/400/.test(badModel[0].title));
  assert.ok(/model/i.test(badModel[0].fix ?? ""));
});

test("a healthy provider produces no actionable findings", () => {
  const cli = diagnoseProvider(pinfo(), pauth({ account: "me@example.com" }), pcheck({ id: "opencode" }));
  assert.deepEqual(actionableFindings(cli), []);
});

test("designToMermaid exports shapes and bound arrows as a Mermaid flowchart", () => {
  const doc = defaultDoc("flow");
  const a = createNode("rect", 0, 0, 140, 60, "Client");
  a.text = "Client";
  const b = createNode("diamond", 240, 0, 140, 80, "Auth?");
  b.text = "Auth?";
  const c = createNode("ellipse", 480, 0, 140, 60, "API");
  c.text = "API";
  const edge = createNode("arrow", 140, 30, 100, 1, "Arrow");
  edge.startBinding = a.id;
  edge.endBinding = b.id;
  edge.text = "request";
  doc.pages[0].frames[0].nodes.push(a, b, c, edge);

  const mmd = designToMermaid(doc);
  assert.ok(mmd.startsWith("flowchart LR"));
  assert.ok(mmd.includes('N1["Client"]'));
  assert.ok(mmd.includes('N2{"Auth?"}'));
  assert.ok(mmd.includes('N3(["API"])'));
  assert.ok(mmd.includes('N1 -->|"request"| N2'));
});

test("flipNodes mirrors arrow points, toggles shape flips, and leaves text/locked nodes alone", () => {
  const doc = defaultDoc("flip");
  const tri = createNode("triangle", 0, 0, 100, 80, "Tri");
  const arrow = createNode("arrow", 200, 0, 120, 40, "Arr");
  arrow.points = [
    { x: 0, y: 40 },
    { x: 120, y: 0 },
  ];
  const label = createNode("text", 0, 100, 100, 24, "Note");
  const locked = createNode("rect", 300, 0, 50, 50, "Lock");
  locked.locked = true;
  doc.pages[0].frames[0].nodes.push(tri, arrow, label, locked);
  const all = [tri.id, arrow.id, label.id, locked.id];

  const fx = flipNodes(doc, all, "x");
  const nodes = fx.pages[0].frames[0].nodes;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // Arrow points mirror within the 120-wide box.
  assert.deepEqual(byId.get(arrow.id)?.points, [
    { x: 120, y: 40 },
    { x: 0, y: 0 },
  ]);
  // Bbox shapes toggle the flip flag instead of baking geometry.
  assert.equal(byId.get(tri.id)?.flipX, true);
  assert.equal(byId.get(tri.id)?.flipY, undefined);
  // Text is never mirrored; locked nodes never move.
  assert.equal(byId.get(label.id)?.flipX, undefined);
  assert.equal(byId.get(locked.id)?.flipX, undefined);

  const fy = flipNodes(fx, [tri.id], "y");
  const tri2 = fy.pages[0].frames[0].nodes.find((n) => n.id === tri.id);
  assert.equal(tri2?.flipX, true);
  assert.equal(tri2?.flipY, true);
});

test("Dodo Payments license evaluation enforces 14-day offline grace and tier inference", () => {
  assert.equal(inferPlanFromProduct("CodeVeen Pro Monthly"), "pro");
  assert.equal(inferPlanFromProduct("CodeVeen Cloud & Team"), "team");

  const base: LicenseRecord = {
    licenseKey: "CVPRO-1111-2222-3333",
    instanceId: "lki_abc",
    licenseKeyId: "lic_123",
    plan: "pro",
    productId: "pdt_123",
    productName: "CodeVeen Pro",
    customerEmail: "dev@example.com",
    customerName: "Dev",
    env: "live",
    activatedAt: "2026-12-01T00:00:00Z",
    validatedAt: "2026-12-01T00:00:00Z",
    status: "active",
  };

  // Day 1: active, not in grace
  const day1 = evaluateLicense(base, Date.parse("2026-12-02T00:00:00Z"));
  assert.equal(day1.isPro, true);
  assert.equal(day1.inGrace, false);

  // Day 6 offline: still Pro inside 14-day grace
  const day6 = evaluateLicense(base, Date.parse("2026-12-07T00:00:00Z"));
  assert.equal(day6.isPro, true);
  assert.equal(day6.inGrace, true);
  assert.equal(day6.graceDaysLeft, 8);

  // Day 20 offline: degrades cleanly back to Free
  const day20 = evaluateLicense(base, Date.parse("2026-12-21T00:00:00Z"));
  assert.equal(day20.isPro, false);
  assert.equal(day20.tier, "free");
});

test("Cost ledger aggregates spend & tokens honestly and exports CSV", () => {
  const mk = (over: Partial<RunRecord>): RunRecord => ({
    run_id: "r1",
    thread_root: "t1",
    message_id: "m1",
    provider: "claude-code",
    model: "sonnet",
    status: "done",
    prompt: "Fix auth",
    cwd: "/tmp",
    output: "ok",
    stderr_tail: "",
    exit_code: 0,
    error: null,
    context_chars: 100,
    permission_mode: "supervised",
    created_at: "2026-12-10T10:00:00Z",
    updated_at: "2026-12-10T10:01:00Z",
    finished_at: "2026-12-10T10:01:00Z",
    last_seq: 3,
    gate_status: "passed",
    gate_json: "",
    run_mode: "act",
    plan_id: null,
    cost_kind: "reported",
    cost_usd: 0.045,
    usage_json: JSON.stringify({ input_tokens: 1200, output_tokens: 450 }),
    ...over,
  });

  const ledger = buildLedger([
    mk({ run_id: "r1", provider: "claude-code", cost_usd: 0.045 }),
    mk({ run_id: "r2", provider: "ollama", cost_kind: "unknown", cost_usd: null, usage_json: "" }),
  ]);
  assert.equal(ledger.totalRuns, 2);
  assert.equal(ledger.knownUsd, 0.045);
  assert.equal(ledger.totalInputTokens, 1200);
  assert.equal(ledger.byProvider.length, 2);
  assert.ok(ledgerToCsv([mk({})]).includes("claude-code"));
  assert.ok(filterWorkflowPacks("/security").some((p) => p.id === "security-preflight"));
});

// ---- editor: Ctrl+Tab follows recently-used files ----
test("Ctrl+Tab walks recently-used files, not the tab-strip order", () => {
  // Open a, b, c in that order; you were last in b, then c.
  let recent: string[] = [];
  for (const p of ["a.ts", "b.ts", "c.ts"]) recent = touchRecent(recent, p, 32);
  assert.deepEqual(mruRing(recent, "c.ts"), ["b.ts", "a.ts"]);

  // Ctrl+tab from c.ts must land on b.ts (the file you just left), not
  // on whatever happens to sit next to the tab.
  assert.equal(nextInRing(recent, "c.ts", 1, ["a.ts", "b.ts", "c.ts"]), "b.ts");
  // Ctrl+shift+tab walks the ring backwards: the least recent open file.
  assert.equal(nextInRing(recent, "c.ts", -1, ["a.ts", "b.ts", "c.ts"]), "a.ts");

  // Re-touching a file moves it to the front without duplicating it.
  recent = touchRecent(recent, "a.ts", 32);
  assert.deepEqual(recentReport(recent), ["a.ts", "c.ts", "b.ts"]);
});

function recentReport(r: string[]): string[] {
  return r;
}

test("a closed tab never consumes a Ctrl+Tab step, and the ring is bounded", () => {
  const recent = touchRecent(touchRecent(touchRecent([], "a.ts"), "b.ts"), "c.ts");
  // c.ts still sits in history after being closed, but only a and b are open.
  const pruned = pruneRecent(recent, ["a.ts", "b.ts"]);
  assert.deepEqual(pruned, ["b.ts", "a.ts"]);
  assert.equal(nextInRing(recent, "a.ts", 1, ["a.ts", "b.ts"]), "b.ts");
  // A file open but never visited this session is still one step away.
  assert.equal(nextInRing(["a.ts"], "a.ts", 1, ["a.ts", "z.ts"]), "z.ts");

  let many: string[] = [];
  for (let i = 0; i < 50; i++) many = touchRecent(many, `f${i}.ts`, 32);
  assert.equal(many.length, 32);
  assert.equal(many[0], "f49.ts");
});

// ---- editor: find bar ----
test("find validation uses the flags the search actually compiles with", () => {
  assert.equal(isValidFindRegex("foo(bar"), false);
  assert.equal(isValidFindRegex("\\p{L}+"), true);
  assert.equal(isValidFindRegex(""), true);
});

test("pasting text into Find keeps it literal unless regex mode is on", () => {
  const plain = pasteToFindQuery("a.b(c)", { regex: false });
  assert.equal(plain.query, "a.b(c)");

  const regex = pasteToFindQuery("a.b(c)", { regex: true });
  assert.equal(regex.query, "a\\.b\\(c\\)");
  assert.equal(isValidFindRegex(regex.query), true);

  // A pasted block becomes whitespace-tolerant rather than a raw newline.
  const block = pasteToFindQuery("  const x = 1;\n  return x;\n", { regex: true });
  assert.equal(block.query, "const\\s+x\\s+=\\s+1;\\s+return\\s+x;");
  assert.equal(block.opts.regex, true);
});

// ---- shortcuts ----
test("zoom-out matches both minus and underscore, and the numpad keys", () => {
  const ev = (key: string) => ({ key, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }) as KeyboardEvent;
  assert.equal(isShortcut(ev("-"), "zoom-out"), true);
  // Ctrl+Shift+minus reports "_" on a US layout.
  assert.equal(isShortcut(ev("_"), "zoom-out"), true);
  assert.equal(isShortcut(ev("subtract"), "zoom-out"), true);
  assert.equal(isShortcut(ev("+"), "zoom-in"), true);
  assert.equal(isShortcut(ev("add"), "zoom-in"), true);
  // Unrelated keys must not be swallowed.
  assert.equal(isShortcut(ev("p"), "zoom-out"), false);
});
