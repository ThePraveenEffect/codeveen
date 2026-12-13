// Dev-only autotest event listeners extracted from App.tsx so production
// bundles stay lean and clean. Loaded dynamically when import.meta.env.DEV.
import { parseDrawing, starterDoc } from "../features/drawing/convert";
import { createNode, insertNode } from "../features/drawing/engine/doc";
import { pageToSvg } from "../features/drawing/engine/svg";
import { gitStore } from "../features/git/gitStore";
import type { View } from "../shared/types";
import { runsStore } from "./runsStore";
import { plainError, toast } from "../shared/toast";
import * as api from "./tauri";
import type { SendOptions } from "./useBridge";

export type AutotestDeps = {
  autotestOnce: React.MutableRefObject<Set<string>>;
  bridge: {
    send: (text: string, opts: SendOptions) => Promise<string | null>;
    reload: () => Promise<void>;
    /** Last send failure — read only for the diagnostic log line. */
    sendError?: { code?: string; message?: string } | null;
  };
  ws: {
    projectCwd: string;
    loadFiles: () => Promise<void>;
    switchWorkspace: (path: string) => Promise<unknown>;
  };
  setView: (v: View) => void;
  setActive: (id: string) => void;
  setPalette: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setTerminalOpen: (open: boolean) => void;
  setProviderSel: (id: string) => void;
  openFile: (path: string) => void;
};

export function attachAutotestListeners(deps: AutotestDeps): () => void {
  api.autotestLog("harness-attach-start");
  const {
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
  } = deps;

  const workParentOf = (cwd: string) => cwd.replace(/\/[^/]+$/, "");

  const unlisteners = [
    api.onAutotest("autotest-status", async () => {
      if (autotestOnce.current.has("status")) return;
      autotestOnce.current.add("status");
      const camicDir = `${workParentOf(ws.projectCwd)}/camic`;
      const st = await api.gitStatus(camicDir).catch(() => null);
      api.autotestLog(`branch-camic ${st?.branch || st?.summary || "?"}`);
      const off = await api.setWatcher(false);
      api.autotestLog(`watcher-off ${off}`);
      await new Promise((r) => setTimeout(r, 1200));
      const on = await api.setWatcher(true);
      api.autotestLog(`watcher-on ${on}`);
      bridge.reload();
    }),
    api.onAutotest("autotest-models", async () => {
      setView("models");
      setTimeout(() => api.autotestLog("models-ui-ready"), 2500);
    }),
    api.onAutotest("autotest-director", async () => {
      try {
        await api.runsStart({ provider: "gemini", model: "gemini-2.5-flash", prompt: "Edit calc.js and fix the bug" }, () => {});
        api.autotestLog("suggest-ui-FAILED-TO-BLOCK");
      } catch (e) {
        toast.error(plainError(e)); api.autotestLog(`suggest-ui-blocked ${plainError(e)}`);
      }
      setView("models");
      setTimeout(() => api.autotestLog("suggest-ui-ready"), 2000);
      setTimeout(() => { setView("runs"); void runsStore.refreshHistory(); }, 5000);
      setTimeout(() => api.autotestLog("escalation-ui-ready"), 8000);
    }),
    api.onAutotest("autotest-palette", async () => {
      await ws.loadFiles();
      setPalette(true);
      const files = await api.listProjectFiles().catch(() => []);
      const target = files.find((f) => f.path.endsWith("desktop/app/src/app/App.tsx"));
      if (target)
        setTimeout(() => {
          setPalette(false);
          openFile(target.path);
          api.autotestLog(`palette-preview ${target.path} editor`);
        }, 1200);
    }),
    api.onAutotest<string>("autotest-runs", async (scenario) => {
      const key = `runs-${scenario}`;
      if (autotestOnce.current.has(key)) return;
      autotestOnce.current.add(key);
      try {
        if (scenario === "streaming") {
          const id = await bridge.send("streaming proof: count slowly", { threadRoot: null, provider: "fixture-slow", attachments: [] });
          if (id) {
            setView("threads");
            setActive(id);
            setTimeout(() => setActive(id), 1200);
            setTimeout(() => setActive(id), 2500);
          }
          void runsStore.refreshHistory();
          setTimeout(() => { void runsStore.refreshHistory(); }, 800);
          setTimeout(() => api.autotestLog("runs-ui-streaming-ready"), 2000);
          const all = await api.providerAuthStatusAll();
          api.autotestLog(`runs-acl-auth count=${all.length} states=${all.map((a) => a.state).join(",")}`);
        } else if (scenario === "board") {
          setView("runs");
          void api.runsStart({ provider: "fixture-slow", prompt: "board slow run" }, () => {});
          void api.runsStart({ provider: "fixture-echo", prompt: "board echo run" }, () => {});
          setTimeout(() => { void runsStore.refreshHistory(); api.autotestLog("runs-ui-board-ready"); }, 2500);
        } else if (scenario === "failed") {
          const id = await bridge.send("failed proof: this provider will fail", { threadRoot: null, provider: "fixture-fail", attachments: [] });
          if (id) { setActive(id); setView("threads"); }
          setTimeout(() => { void bridge.reload(); api.autotestLog("runs-ui-failed-ready"); }, 3000);
        } else if (scenario === "pin") {
          const id = await bridge.send("pin proof first message", { threadRoot: null, provider: "fixture-echo", attachments: [] });
          if (id) {
            setActive(id);
            setView("threads");
            setTimeout(async () => {
              setProviderSel("fixture-fail");
              const id2 = await bridge.send("pin proof follow-up", { threadRoot: id, provider: "fixture-fail", attachments: [] });
              api.autotestLog(`runs-ui-pin-sent ${id2}`);
              setTimeout(async () => {
                const hist = await api.runsHistory(10);
                const follow = hist.find((r) => r.message_id === id2);
                api.autotestLog(`runs-ui-pin-result provider=${follow?.provider} status=${follow?.status}`);
              }, 4000);
            }, 3000);
          }
        }
      } catch (e) {
        api.autotestLog(`runs-ui-${scenario}-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-providers2", async (scenario) => {
      const key = `providers2-${scenario}`;
      if (autotestOnce.current.has(key)) return;
      autotestOnce.current.add(key);
      setView("providers");
      // ProvidersView owns the modal/cards. Stash the scenario so a
      // late-mounting view still picks it up, and dispatch twice.
      (window as unknown as { __providers2Scenario?: string }).__providers2Scenario = scenario;
      api.autotestLog(`providers2-harness-dispatch ${scenario}`);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent("codeveen-providers2", { detail: scenario }));
      }, 2500);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent("codeveen-providers2", { detail: scenario }));
      }, 6000);
    }),
    api.onAutotest<string>("autotest-muse", async (scenario) => {
      const key = `muse-${scenario}`;
      if (autotestOnce.current.has(key)) return;
      autotestOnce.current.add(key);
      try {
        if (scenario === "card") {
          setView("providers");
          const h = await api.museBridgeHealth().catch(() => null);
          api.autotestLog(`muse-health heartbeat=${h?.heartbeat_age_secs} source=${h?.heartbeat_source} queue=${h?.queue_depth} claimed=${h?.claimed} done=${h?.done_count} latency=${h?.last_reply_latency_ms} ext=${h?.extension_installed} cli=${h?.cli_installed}`);
          setTimeout(() => api.autotestLog("muse-ui-card-ready"), 3500);
        } else if (scenario === "providers") {
          setView("providers");
          const ping = await api.providerApiCheck("muse-bridge", true).catch(() => null);
          const meta = await api.providerMeta().catch(() => []);
          api.autotestLog(`muse-ping status=${ping?.status} latency=${ping?.latency_ms} detail=${ping?.detail}`);
          api.autotestLog(`muse-meta ${meta.map((x) => `${x.id}:models=${x.models.length}:usage=${x.usage ? "yes" : "none"}`).join(" ")}`);
          setTimeout(() => api.autotestLog("muse-ui-providers-ready"), 3000);
        } else if (scenario === "gate") {
          setView("runs");
          await runsStore.refreshHistory();
          const hist = await api.runsHistory(20).catch(() => []);
          const gated = hist.filter((r) => r.gate_status && r.gate_status !== "pending");
          api.autotestLog(`muse-gate runs=${hist.length} gated=${gated.map((r) => `${r.provider}:${r.gate_status}`).join(",")}`);
          setTimeout(() => api.autotestLog("muse-ui-gate-ready"), 3000);
        } else if (scenario === "draw") {
          let doc = starterDoc("aaa-stage2-proof");
          const frameId = doc.pages[0].frames[0].id;
          const box1 = { ...createNode("rect", 120, 120, 220, 90, "Agent bridge"), text: "Agent bridge", stroke: "#E8E8EC", strokeWidth: 2.5, fill: "", labelColor: "#F4F4F7", fontSize: 20 };
          const box2 = { ...createNode("diamond", 480, 110, 180, 110, "Proof gate"), text: "Proof gate", stroke: "#E8E8EC", strokeWidth: 2.5, fill: "", labelColor: "#F4F4F7", fontSize: 20 };
          const box3 = { ...createNode("ellipse", 280, 330, 200, 90, "Runs board"), text: "Runs board", stroke: "#E8E8EC", strokeWidth: 2.5, fill: "", labelColor: "#F4F4F7", fontSize: 20, locked: true };
          const arrow = { ...createNode("arrow", 340, 160, 140, 10, "checks"), stroke: "#E8E8EC", strokeWidth: 2.5, points: [{ x: 0, y: 5 }, { x: 140, y: 5 }] };
          doc = insertNode(doc, frameId, box1);
          doc = insertNode(doc, frameId, box2);
          doc = insertNode(doc, frameId, box3);
          doc = insertNode(doc, frameId, arrow);
          await api.writeDrawing("aaa-stage2-proof", JSON.stringify(doc));
          const parsed = parseDrawing("aaa-stage2-proof", await api.readDrawing("aaa-stage2-proof"));
          const svgPath = await api.exportDrawingSvg("aaa-stage2-proof", pageToSvg(parsed.pages[0]));
          const pngPath = await api.exportDrawingPng("aaa-stage2-proof", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=");
          const pngCheck = await api.readBinaryFile(pngPath).catch(() => null);
          api.autotestLog(`muse-draw-png path=${pngPath} bytes=${pngCheck?.size ?? 0}`);
          const g = await api.graphData().catch(() => null);
          const drawingNodes = g?.nodes.filter((n) => n.kind === "drawing").map((n) => n.id) ?? [];
          const contains = g?.edges.filter((e) => e.kind === "contains" && e.dst.startsWith("drawing:")).length ?? 0;
          api.autotestLog(`muse-draw svg=${svgPath} graphDrawings=${drawingNodes.join(",")} containsEdges=${contains} project=${g?.nodes.some((n) => n.kind === "project")}`);
          setView("drawing");
          setTimeout(() => api.autotestLog("muse-ui-draw-ready"), 4000);
        }
      } catch (e) {
        api.autotestLog(`muse-ui-${scenario}-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-entry", async () => {
      if (autotestOnce.current.has("entry")) return;
      autotestOnce.current.add("entry");
      const waitFor = async (fn: () => boolean | Promise<boolean>, secs: number): Promise<boolean> => {
        const deadline = Date.now() + secs * 1000;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await new Promise((r) => setTimeout(r, 400));
        }
        return false;
      };
      try {
        // Provider route through the app's own Composer send path.
        api.autotestLog("entry-ui-start");
        await ws.switchWorkspace("/tmp/codeveen-r2-ui-sandbox").catch(() => {});
        const okId = await bridge.send("Reply with exactly: ENTRY-UI-OK", { threadRoot: null, provider: "opencode", model: "openrouter/nvidia/nemotron-3.5-lightning:free", attachments: [] });
        api.autotestLog(`entry-ui-sent id=${okId} sendError=${bridge.sendError?.code ?? ""}:${bridge.sendError?.message ?? ""}`);
        setView("threads");
        if (okId) setActive(okId);
        const okDone = await waitFor(async () => {
          const h = await api.runsHistory(20).catch(() => []);
          const r = h.find((x) => x.message_id === okId);
          // Gate evaluates checks for the run cwd; a cwd with no
          // configured checks honestly reports "skipped".
          return r?.status === "done" && (r.gate_status === "passed" || r.gate_status === "skipped");
        }, 180);
        const h1 = await api.runsHistory(20).catch(() => []);
        const okRun = h1.find((x) => x.message_id === okId);
        const okRec = okRun ? await api.runsGet(okRun.run_id).catch(() => null) : null;
        api.autotestLog(`entry-ui-opencode done=${okDone} marker=${okRec?.output.includes("ENTRY-UI-OK")} gate=${okRec?.gate_status} cost=${okRec?.cost_kind}:${okRec?.cost_usd} run=${okRun?.run_id}`);
        setTimeout(() => api.autotestLog("entry-ui-ready"), 1200);
        // Blocked route: preflight rejects the send BEFORE any
        // message/run is written (P1-12), with a plain-words,
        // actionable error. Accept either that rejection or a
        // failed run record carrying the same code.
        let badId: string | null = null;
        let sendError = "";
        try {
          badId = await bridge.send("Reply with exactly: ENTRY-UI-CLAUDE", { threadRoot: null, provider: "claude-code", model: "sonnet", attachments: [] });
        } catch (e) {
          sendError = String(e);
        }
        setView("threads");
        if (badId) setActive(badId); else if (okId) setActive(okId);
        await waitFor(() => /local endpoint|provider_misconfigured|not authenticated/i.test(document.body?.innerText ?? ""), 10);
        const badDone = badId ? await waitFor(async () => {
          const h = await api.runsHistory(20).catch(() => []);
          return h.find((x) => x.message_id === badId)?.status === "failed";
        }, 120) : false;
        await new Promise((r) => setTimeout(r, 1500));
        const h2 = await api.runsHistory(20).catch(() => []);
        const badRun = badId ? h2.find((x) => x.message_id === badId) : undefined;
        const badRec = badRun ? await api.runsGet(badRun.run_id).catch(() => null) : null;
        // bridge.send surfaces preflight errors in the UI error
        // banner (sendError state), not as a throw: read the DOM.
        const domText = document.body?.innerText ?? "";
        const errCode = badRec?.error?.code ?? (sendError.match(/provider_misconfigured|provider_not_authenticated|model_unavailable/)?.[0] ?? (/provider_misconfigured|local endpoint/i.test(domText) ? "provider_misconfigured" : /not authenticated|sign in/i.test(domText) ? "provider_not_authenticated" : ""));
        const errText = badRec?.error?.message ?? (sendError || domText.match(/[^\n]*(local endpoint|provider_misconfigured)[^\n]*/i)?.[0] || "");
        const actionable = /local endpoint|sign in|login|pick a Claude model|proxy/i.test(errText);
        const actionBtn = [...document.querySelectorAll("button")].some((b) => /pick a model|connect/i.test(b.textContent ?? ""));
        api.autotestLog(`entry-ui-claude blocked=${!badId || badDone} error=${errCode} actionable=${actionable} actionButton=${actionBtn} run=${badRun?.run_id ?? "none"} msg=${errText.slice(0, 120)}`);
        setTimeout(() => api.autotestLog("entry-ui-claude-ready"), 1200);
      } catch (e) {
        api.autotestLog(`entry-ui-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-r2", async (scenario) => {
      const key = `r2-${scenario}`;
      if (autotestOnce.current.has(key)) return;
      autotestOnce.current.add(key);
      const waitFor = async (fn: () => boolean | Promise<boolean>, secs: number): Promise<boolean> => {
        const deadline = Date.now() + secs * 1000;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await new Promise((r) => setTimeout(r, 300));
        }
        return false;
      };
      const SANDBOX = "/tmp/codeveen-r2-ui-sandbox";
      try {
        if (scenario === "attention") {
          await ws.switchWorkspace(SANDBOX).catch(() => {});
          const needsId = await bridge.send("r2 attention: this will fail", { threadRoot: null, provider: "fixture-fail", attachments: [] });
          const settledId = await bridge.send("r2 attention: settle me", { threadRoot: null, provider: "fixture-echo", attachments: [] });
          const snoozedId = await bridge.send("r2 attention: snooze me", { threadRoot: null, provider: "fixture-fail", attachments: [] });
          await waitFor(async () => {
            const h = await api.runsHistory(30).catch(() => []);
            const st = (id: string | null) => h.find((r) => r.message_id === id)?.status;
            return st(settledId) === "done" && st(needsId) === "failed" && st(snoozedId) === "failed";
          }, 40);
          if (settledId) await api.threadAttentionSet(settledId, "settled").catch(() => {});
          if (snoozedId) await api.threadAttentionSet(snoozedId, "snoozed", new Date(Date.now() + 3600_000).toISOString()).catch(() => {});
          // Start the running thread last (30s fixture) so it is
          // still running when the inbox screenshot is taken.
          const runningId = await bridge.send("r2 attention: slow run", { threadRoot: null, provider: "fixture-echo", attachments: [] });
          if (runningId) {
            await api.runsStart({ provider: "fixture-slowlong", prompt: "slow attention run", threadRoot: runningId, cwd: SANDBOX }, () => {}).catch(() => {});
          }
          setView("threads");
          if (needsId) setActive(needsId);
          const ok = await waitFor(() => {
            const order = [...document.querySelectorAll("[data-testid^='inbox-section-']")].map((el) => el.getAttribute("data-testid"));
            return order.includes("inbox-section-needs_you") && order.includes("inbox-section-settled");
          }, 20);
          const order = [...document.querySelectorAll("[data-testid^='inbox-section-']")].map((el) => el.getAttribute("data-testid")?.replace("inbox-section-", ""));
          const sectionOf = (id: string | null) => id ? document.querySelector(`[data-testid='thread-row-${id}']`)?.getAttribute("data-section") : null;
          api.autotestLog(`r2-attention sections=${order.join(",")} needs=${sectionOf(needsId)} running=${sectionOf(runningId)} settled=${sectionOf(settledId)} snoozed=${sectionOf(snoozedId)} dom=${ok}`);
          setTimeout(() => api.autotestLog("r2-ui-attention-ready"), 800);
          await new Promise((r) => setTimeout(r, 3500));
          // Settle the snoozed thread and confirm the row moves
          // sections in the DOM (UI action path is the same API).
          if (snoozedId) await api.threadAttentionSet(snoozedId, "settled").catch(() => {});
          const moved = await waitFor(() => sectionOf(snoozedId) === "settled", 30);
          const attnAfter = await api.threadAttentionList().catch(() => []);
          const apiSection = attnAfter.find((a) => a.thread_root === snoozedId)?.section;
          api.autotestLog(`r2-attention-settle-move moved=${moved} section=${sectionOf(snoozedId)} apiSection=${apiSection}`);
          if (runningId) {
            const h = await api.runsHistory(30).catch(() => []);
            const r = h.find((x) => x.message_id === runningId);
            if (r) await api.runsCancel(r.run_id).catch(() => {});
          }
        } else if (scenario === "approval") {
          const threadId = await bridge.send("r2 approval thread", { threadRoot: null, provider: "fixture-echo", attachments: [] });
          await waitFor(async () => {
            const h = await api.runsHistory(20).catch(() => []);
            return h.find((r) => r.message_id === threadId)?.status === "done";
          }, 30);
          if (!threadId) throw new Error("no thread");
          setView("threads");
          setActive(threadId);
          // Thread pin wins over the requested provider (no silent
          // reroute): re-pin to fixture-write so the approved run
          // really writes the counter file.
          await api.threadPinSet(threadId, "fixture-write", "").catch(() => {});
          const counterBefore = (await api.readTextFile(`${SANDBOX}/fixture-write-counter.txt`).catch(() => "")).trim().split("\n").filter(Boolean).length;
          const runId = await api.runsStart({ provider: "fixture-write", prompt: "write the counter file", threadRoot: threadId, cwd: SANDBOX }, () => {});
          const cardSeen = await waitFor(() => !!document.querySelector("[data-testid^='approval-card-']"), 25);
          const apprList = await api.approvalsList(undefined, true).catch(() => []);
          api.autotestLog(`r2-approval card=${cardSeen} run=${runId} pending=${apprList.length} roots=${apprList.map((a) => a.thread_root).join(",")} cardsEl=${!!document.querySelector("[data-testid='thread-attention-cards']")} thread=${threadId}`);
          setTimeout(() => api.autotestLog("r2-ui-approval-ready"), 1500);
          await new Promise((r) => setTimeout(r, 4500));
          const allowBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow once");
          allowBtn?.click();
          const done = await waitFor(async () => (await api.runsGet(runId).catch(() => null))?.status === "done", 30);
          const counter = await api.readTextFile(`${SANDBOX}/fixture-write-counter.txt`).catch(() => "");
          const counterAfter = counter ? counter.trim().split("\n").filter(Boolean).length : 0;
          const recAfter = await api.runsGet(runId).catch(() => null);
          api.autotestLog(`r2-approval-result done=${done} counterLines=${counterAfter} counterDelta=${counterAfter - counterBefore} wrote=${recAfter?.output.includes("WROTE fixture file")}`);
        } else if (scenario === "question") {
          const threadId = await bridge.send("r2 question thread", { threadRoot: null, provider: "fixture-echo", attachments: [] });
          await waitFor(async () => {
            const h = await api.runsHistory(20).catch(() => []);
            return h.find((r) => r.message_id === threadId)?.status === "done";
          }, 30);
          if (!threadId) throw new Error("no thread");
          setView("threads");
          setActive(threadId);
          await api.threadPinSet(threadId, "fixture-question", "").catch(() => {});
          const runId = await api.runsStart({ provider: "fixture-question", prompt: "ask me about the banner", threadRoot: threadId, cwd: SANDBOX }, () => {});
          const cardSeen = await waitFor(() => !!document.querySelector("[data-testid^='question-card-']"), 25);
          // Type a composer draft, then answer the question: the
          // draft must survive untouched (separate inboxes).
          const ta = document.querySelector("textarea");
          if (ta) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
            setter?.call(ta, "draft-keep-me-42");
            ta.dispatchEvent(new Event("input", { bubbles: true }));
          }
          await new Promise((r) => setTimeout(r, 600));
          const draftBefore = document.querySelector("textarea")?.value ?? "";
          const input = document.querySelector("[data-testid^='question-card-'] input") as HTMLInputElement | null;
          if (input) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
            setter?.call(input, "blue");
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          await new Promise((r) => setTimeout(r, 400));
          const answerBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Answer & resume"));
          answerBtn?.click();
          const done = await waitFor(async () => (await api.runsGet(runId).catch(() => null))?.status === "done", 30);
          const draftAfter = document.querySelector("textarea")?.value ?? "";
          const rec = await api.runsGet(runId).catch(() => null);
          api.autotestLog(`r2-question card=${cardSeen} done=${done} answered=${rec?.output.includes("ANSWERED:blue")} draftBefore=${draftBefore} draftAfter=${draftAfter} draftKept=${draftBefore === "draft-keep-me-42" && draftAfter === "draft-keep-me-42"}`);
        } else if (scenario === "plan") {
          const threadId = await bridge.send("r2 plan thread", { threadRoot: null, provider: "fixture-echo", attachments: [] });
          await waitFor(async () => {
            const h = await api.runsHistory(20).catch(() => []);
            return h.find((r) => r.message_id === threadId)?.status === "done";
          }, 30);
          if (!threadId) throw new Error("no thread");
          setView("threads");
          setActive(threadId);
          await api.threadPinSet(threadId, "fixture-plan", "").catch(() => {});
          const runId = await api.runsStart({ provider: "fixture-plan", prompt: "plan the banner feature", threadRoot: threadId, cwd: SANDBOX, mode: "plan" }, () => {});
          const cardSeen = await waitFor(() => !!document.querySelector("[data-testid^='plan-card-']") && !!document.querySelector("[data-testid^='approval-card-']"), 40);
          const plansNow = await api.plansList(threadId).catch(() => []);
          const apprNow = await api.approvalsList(threadId, true).catch(() => []);
          api.autotestLog(`r2-plan card=${cardSeen} run=${runId} plans=${plansNow.length} planStatus=${plansNow[0]?.status} steps=${plansNow[0]?.steps?.length} pending=${apprNow.length} cardsEl=${!!document.querySelector("[data-testid='thread-attention-cards']")} planEl=${!!document.querySelector("[data-testid^='plan-card-']")} apprEl=${!!document.querySelector("[data-testid^='approval-card-']")}`);
          setTimeout(() => api.autotestLog("r2-ui-plan-ready"), 1500);
          await new Promise((r) => setTimeout(r, 4500));
          const denyBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Deny…");
          denyBtn?.click();
          await new Promise((r) => setTimeout(r, 600));
          const ta = document.querySelector("[data-testid^='approval-card-'] textarea") as HTMLTextAreaElement | null;
          if (ta) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
            setter?.call(ta, "add a tests step first");
            ta.dispatchEvent(new Event("input", { bubbles: true }));
          }
          await new Promise((r) => setTimeout(r, 400));
          const denyConfirm = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Deny & request revision"));
          denyConfirm?.click();
          const revised = await waitFor(async () => {
            const plans = await api.plansList(threadId).catch(() => []);
            return plans.some((p) => p.status === "pending" && p.steps.some((s) => s.title.includes("Address feedback")));
          }, 60);
          api.autotestLog(`r2-plan-revised revised=${revised}`);
          const approveBtn = await waitFor(() => [...document.querySelectorAll("button")].some((b) => b.textContent?.includes("Approve plan")), 20);
          [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Approve plan"))?.click();
          const planDone = await waitFor(async () => {
            const plans = await api.plansList(threadId).catch(() => []);
            return plans.some((p) => p.status === "done");
          }, 90);
          const plans = await api.plansList(threadId).catch(() => []);
          const final = plans.find((p) => p.status === "done");
          api.autotestLog(`r2-plan-result approveBtn=${approveBtn} done=${planDone} steps=${final?.steps.map((s) => `${s.seq}:${s.status}`).join(",")} checkpoints=${final?.steps.every((s) => s.checkpoint.length > 0)}`);
          setTimeout(() => api.autotestLog("r2-ui-plan-done-ready"), 1200);
        } else if (scenario === "full-warning") {
          setView("threads");
          const toggle = document.querySelector("[data-testid='permission-toggle']") as HTMLButtonElement | null;
          toggle?.click();
          const seen = await waitFor(() => !!document.querySelector("[data-testid='full-access-warning']"), 10);
          api.autotestLog(`r2-full-warning seen=${seen}`);
          setTimeout(() => api.autotestLog("r2-ui-full-warning-ready"), 1500);
          await new Promise((r) => setTimeout(r, 4500));
          const stay = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Stay Supervised"));
          stay?.click();
          await new Promise((r) => setTimeout(r, 600));
          const gone = !document.querySelector("[data-testid='full-access-warning']");
          api.autotestLog(`r2-full-warning-closed gone=${gone}`);
        }
      } catch (e) {
        api.autotestLog(`r2-ui-${scenario}-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-r2-quit", async (scenario) => {
      const key = `r2-quit-${scenario}`;
      if (autotestOnce.current.has(key)) return;
      autotestOnce.current.add(key);
      const waitFor = async (fn: () => boolean | Promise<boolean>, secs: number): Promise<boolean> => {
        const deadline = Date.now() + secs * 1000;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await new Promise((r) => setTimeout(r, 300));
        }
        return false;
      };
      try {
        const runId = await api.runsStart({ provider: "fixture-slow", prompt: "quit proof slow run" }, () => {});
        await new Promise((r) => setTimeout(r, 2500));
        const rec = await api.runsGet(runId).catch(() => null);
        const pid = rec?.output.match(/GRANDCHILD:(\d+)/)?.[1] ?? "0";
        api.autotestLog(`r2-quit-started run=${runId} grandchild=${pid} status=${rec?.status}`);
        api.windowClose();
        const dialogSeen = await waitFor(() => !!document.querySelector("[data-testid='quit-dialog']"), 15);
        api.autotestLog(`r2-quit-dialog seen=${dialogSeen} scenario=${scenario}`);
        setTimeout(() => api.autotestLog("r2-ui-quit-ready"), 1200);
        await new Promise((r) => setTimeout(r, 4500));
        if (scenario === "cancel") {
          document.querySelector<HTMLButtonElement>("[data-testid='quit-cancel']")?.click();
          await new Promise((r) => setTimeout(r, 800));
          const gone = !document.querySelector("[data-testid='quit-dialog']");
          const after = await api.runsGet(runId).catch(() => null);
          api.autotestLog(`r2-quit-cancel dialogGone=${gone} runStatus=${after?.status} grandchild=${pid}`);
          await api.runsCancel(runId).catch(() => {});
        } else {
          api.autotestLog(`r2-quit-anyway-clicking grandchild=${pid} run=${runId}`);
          document.querySelector<HTMLButtonElement>("[data-testid='quit-anyway']")?.click();
        }
      } catch (e) {
        api.autotestLog(`r2-quit-${scenario}-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-send", (payload) => {
      if (autotestOnce.current.has("send")) return;
      autotestOnce.current.add("send");
      bridge.send(payload, { threadRoot: null, provider: null, attachments: [] });
    }),
    api.onAutotest("autotest-explorer", async () => {
      if (autotestOnce.current.has("explorer")) return;
      autotestOnce.current.add("explorer");
      setView("editor");
      try {
        const tree = await api.listFileTree("project");
        const hasDesktop = tree.children.some((c) => c.name === "desktop" && c.is_dir);
        api.autotestLog(`explorer-tree root=${tree.name} children=${tree.children.length} desktop=${hasDesktop}`);
        const srcDir = `${ws.projectCwd}/desktop/app/src`;
        const testDir = `${srcDir}/__explorer_test__`;
        await api.deletePath(testDir).catch(() => null);
        const folder = await api.createFolder(srcDir, "__explorer_test__");
        api.autotestLog(`explorer-mkdir ${folder.rel}`);
        const file = await api.createFile(testDir, "nested/hello.ts");
        api.autotestLog(`explorer-create ${file.rel}`);
        await api.writeTextFile(file.path, "export const hi = 42;\n");
        const back = await api.readTextFile(file.path);
        api.autotestLog(`explorer-write-read ${back.includes("42") ? "ok" : "mismatch"}`);
        const renamed = await api.renamePath(file.path, "renamed.ts");
        api.autotestLog(`explorer-rename ${renamed.name}`);
        const copy = await api.copyPath(renamed.path, testDir);
        api.autotestLog(`explorer-copy ${copy.name}`);
        const copyRenamed = await api.renamePath(copy.path, "moved.ts");
        const moved = await api.movePath(copyRenamed.path, `${testDir}/nested`);
        api.autotestLog(`explorer-move ${moved.rel}`);
        const del = await api.deletePath(moved.path);
        const restored = await api.restorePath(del.path, del.rel);
        api.autotestLog(`explorer-trash-restore ${restored.name}`);
        await api.deletePath(testDir);
        api.autotestLog("explorer-cleanup ok");
        const doc = starterDoc("autotest-selfseed");
        await api.writeDrawing("autotest-selfseed", JSON.stringify(doc));
        const raw = await api.readDrawing("autotest-selfseed");
        const parsed = parseDrawing("autotest-selfseed", raw);
        const svg = pageToSvg(parsed.pages[0]);
        const nodes = parsed.pages[0].frames.reduce((n, f) => n + f.nodes.length, 0);
        api.autotestLog(`explorer-drawing nodes=${nodes} svg=${svg.trimStart().startsWith("<svg") ? "ok" : "bad"}`);
        await api.writeDrawing("autotest-legacy", JSON.stringify({ shapes: [{ id: "s1", kind: "box", color: "#e45a3a", x: 10, y: 10, w: 100, h: 60 }] }));
        const legacy = parseDrawing("autotest-legacy", await api.readDrawing("autotest-legacy"));
        const legacyNodes = legacy.pages[0].frames.reduce((n, f) => n + f.nodes.length, 0);
        api.autotestLog(`explorer-legacy-convert nodes=${legacyNodes}`);
        api.autotestLog("explorer-done");
      } catch (e) {
        api.autotestLog(`explorer-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-media", async (path) => {
      if (autotestOnce.current.has("media")) return;
      autotestOnce.current.add("media");
      try {
        const f = await api.readBinaryFile(path);
        api.autotestLog(`media-read mime=${f.mime} size=${f.size} b64=${f.base64.length}`);
        const hits = await api.searchFiles("read_binary_file", false);
        api.autotestLog(`media-search hits=${hits.length}`);
        const tiny = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
        const out = await api.exportDrawingPng("autotest-media", tiny);
        const back = await api.readBinaryFile(out);
        api.autotestLog(`media-png-export size=${back.size}`);
        api.autotestLog("media-done");
      } catch (e) {
        api.autotestLog(`media-failed ${String(e)}`);
      }
    }),
    api.onAutotest("autotest-arch", async () => {
      if (autotestOnce.current.has("arch")) return;
      autotestOnce.current.add("arch");
      try {
        const g = await api.graphData();
        api.autotestLog(`arch-graph nodes=${g.nodes.length} edges=${g.edges.length}`);
        const git = await api.gitStatus(ws.projectCwd);
        api.autotestLog(`arch-git ${git.summary} subrepos=${git.subrepos.length}`);
        const scratch = `${ws.projectCwd}/desktop/app/src/__autotest_scratch.txt`;
        await api.writeTextFile(scratch, "arch roundtrip 42\n");
        const back = await api.readTextFile(scratch);
        api.autotestLog(`arch-write-read ${back.trim() === "arch roundtrip 42" ? "ok" : "mismatch"}`);
        const seed = await api.saveSeed("autotest seed", "arch proof");
        const seeds = await api.deleteSeed(seed.id);
        api.autotestLog(`arch-seed ok remaining=${seeds.length}`);
        const drawing = await api.writeDrawing("autotest-drawing", JSON.stringify({ shapes: [] }));
        api.autotestLog(`arch-drawing ${drawing.name}`);
        const provs = await api.listProviders();
        api.autotestLog(
          `arch-providers ${provs.map((p) => `${p.id}:${p.installed ? "installed" : "missing"}:${p.enabled ? "on" : "off"}`).join(" ")}`,
        );
        const rishi = await api.heyrishiStatus();
        api.autotestLog(`arch-rishi active=${rishi.active} ${rishi.detail}`);
        const root = await api.sendMessage("CodeVeen autotest arch ping — reply OK", null, null, []);
        const reply = await api.sendMessage("CodeVeen autotest arch follow-up — reply OK", root, null, []);
        const msgs = await api.listMessages();
        const replyMsg = msgs.find((m) => m.id === reply);
        api.autotestLog(
          `arch-continuity root=${root} reply=${reply} thread_root=${replyMsg?.thread_root || "missing"}`,
        );
        api.autotestLog("arch-done");
      } catch (e) {
        api.autotestLog(`arch-failed ${String(e)}`);
      }
    }),
    api.onAutotest<string>("autotest-workspace", async (target) => {
      if (autotestOnce.current.has("workspace")) return;
      autotestOnce.current.add("workspace");
      try {
        const before = await api.workspaceGet();
        api.autotestLog(
          `workspace-before current=${before.current || "none"} recents=${before.recents.length}`,
        );
        if (!target) {
          api.autotestLog(`workspace-welcome suggested=${before.suggested || "none"}`);
          return;
        }
        await ws.switchWorkspace(target);
        setView("editor");
        setTerminalOpen(true);
        const tree = await api.listFileTree("project");
        api.autotestLog(
          `workspace-tree root=${tree.name} children=${tree.children.map((c) => c.name).slice(0, 8).join(",")}`,
        );
        const g = await api.graphData();
        api.autotestLog(`workspace-graph nodes=${g.nodes.length} edges=${g.edges.length}`);
        const hits = await api.searchFiles("import", false);
        api.autotestLog(`workspace-search hits=${hits.length} first=${hits[0]?.rel || "none"}`);
        api.autotestLog("workspace-done");
      } catch (e) {
        api.autotestLog(`workspace-failed ${String(e)}`);
      }
    }),
    api.onAutotest("autotest-workspace-menu", async () => {
      const info = await api.workspaceGet().catch(() => null);
      api.autotestLog(
        `workspace-menu recents=${info?.recents.map((r) => r.path).join(",") || "?"}`,
      );
      window.dispatchEvent(new CustomEvent("codeveen-open-workspace-menu"));
    }),
    api.onAutotest<string>("autotest-git", async (scenario) => {
      if (autotestOnce.current.has("git")) return;
      autotestOnce.current.add("git");
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      try {
        await api.focusWindow();
        const wsInfo = await api.workspaceGet();
        const cwd = wsInfo.current || ws.projectCwd;
        const sandbox = `${cwd}/desktop/.sandbox-repo`;
        const sandboxClone = `${cwd}/desktop/.sandbox-repo-clone`;
        const workParent = workParentOf(cwd);
        const addIfMissing = async (root: string) => {
          const reg = await api.gitRegistryGet();
          if (!reg.repos.some((r) => r.root === root)) await api.gitRepoAdd(root);
        };
        await addIfMissing(sandbox);
        await addIfMissing(sandboxClone);
        await api.gitRepoSetCanonical(sandbox);
        if (scenario === "unique") {
          for (const name of ["owlclip_prod", "owlclip_local", "owlclip_blogonly", "owlclip_fixes"]) {
            await addIfMissing(`${workParent}/${name}`);
          }
          await api.gitRepoSetCanonical(`${workParent}/owlclip_prod`);
        }
        await gitStore.loadAll();
        setView("git");
        await wait(1500);
        if (scenario === "panel") {
          await gitStore.selectRepo(sandbox);
          await wait(2500);
          const st = gitStore.getSnapshot().statuses[sandbox];
          api.autotestLog(
            `git-panel-ready branch=${st?.branch} staged=${st?.staged.length} unstaged=${st?.unstaged.length} untracked=${st?.untracked.length} dirty=${st?.dirty_count}`,
          );
        } else if (scenario === "diff") {
          await gitStore.selectRepo(sandbox);
          await wait(1000);
          await gitStore.openDiff("src/app.ts", "worktree");
          await wait(2500);
          const d = gitStore.getSnapshot().diff;
          api.autotestLog(`git-diff-ready path=${d?.path} adds=${d?.additions} dels=${d?.deletions}`);
        }
        api.autotestLog(`git-scenario-done ${scenario}`);
      } catch (e) {
        api.autotestLog(`git-failed ${typeof e === "object" && e !== null ? JSON.stringify(e) : String(e)}`);
      }
    }),

    // ---- scroll + resize proof harness (slider fix, 9 Dec) ----
    // DOM-driven so the same script runs before and after the fix:
    // pre-fix it records the failures, post-fix it must pass.
    api.onAutotest<string>("autotest-proof", async (scenario) => {
      const key = `proof-${scenario}`;
      if (autotestOnce.current.has(key)) return;
      autotestOnce.current.add(key);
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const log = (line: string) => api.autotestLog(line);
      const q = (sel: string) => document.querySelector(sel) as HTMLElement | null;
      const qa = (sel: string) => [...document.querySelectorAll(sel)] as HTMLElement[];
      const byTestId = (id: string) => q(`[data-testid="${id}"]`);

      type ScrollResult = Record<string, unknown>;
      const testScroller = async (name: string, el: HTMLElement | null): Promise<ScrollResult> => {
        if (!el) return { name, found: false };
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const canScroll = el.scrollHeight > el.clientHeight + 4;
        el.scrollTop = 0;
        await wait(120);
        const before = el.scrollTop;
        el.scrollTop = el.scrollHeight;
        await wait(160);
        const afterSet = el.scrollTop;
        el.scrollTop = 0;
        await wait(80);
        const wheelEv = new WheelEvent("wheel", { deltaY: 240, bubbles: true, cancelable: true });
        el.dispatchEvent(wheelEv);
        // How much of the scrollbar gutter can a thumb grab actually
        // hit? Probe offsets in from the right edge at the thumb's
        // vertical centre; fixed overlays (window-resize strips) steal
        // the outer pixels.
        const thumbY = r.top + Math.min(Math.max(12, r.height - 12), (el.scrollTop / Math.max(1, el.scrollHeight)) * r.height + 14);
        const hitAt = (off: number) => document.elementFromPoint(r.right - off, thumbY) as HTMLElement | null;
        const hit = hitAt(6);
        const thumbHitScroller = !!hit && (hit === el || el.contains(hit));
        const gutter = Math.max(0, el.offsetWidth - el.clientWidth);
        let firstHit = -1;
        for (const off of [2, 4, 6, 8, 10, 12, 14]) {
          const h = hitAt(off);
          if (h && (h === el || el.contains(h))) { firstHit = off; break; }
        }
        const blockedOuter = firstHit < 0 ? gutter : Math.max(0, firstHit - 2);
        const grabbable = Math.max(0, gutter - blockedOuter);
        const outerHit = hitAt(2);
        return {
          name,
          found: true,
          overflowY: cs.overflowY,
          overscrollBehavior: cs.overscrollBehavior,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          canScroll,
          setScrollWorked: !canScroll || afterSet > before,
          afterSet,
          wheelDefaultPrevented: wheelEv.defaultPrevented,
          thumbHitScroller,
          grabbableThumbPx: grabbable,
          scrollbarGutterPx: gutter,
          blockedOuterPx: blockedOuter,
          thumbBlockedBy: thumbHitScroller ? null : (hit ? `${hit.tagName}.${(hit.className || "").toString().slice(0, 80)}` : "none"),
          outerEdgeBlockedBy: outerHit && outerHit !== el && !el.contains(outerHit) ? `${outerHit.tagName}.${(outerHit.className || "").toString().slice(0, 80)}` : null,
          keyboardFocusable: el.tabIndex >= 0,
        };
      };

      const drag = async (el: HTMLElement, dx: number, dy: number) => {
        const r = el.getBoundingClientRect();
        const x0 = r.left + r.width / 2;
        const y0 = r.top + r.height / 2;
        const mkP = (type: string, x: number, y: number) =>
          new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, pointerType: "mouse", buttons: type === "pointerup" ? 0 : 1, isPrimary: true });
        const mkM = (type: string, x: number, y: number) =>
          new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: type === "mouseup" ? 0 : 1 });
        el.dispatchEvent(mkP("pointerdown", x0, y0));
        el.dispatchEvent(mkM("mousedown", x0, y0));
        for (let i = 1; i <= 6; i++) {
          const x = x0 + (dx * i) / 6;
          const y = y0 + (dy * i) / 6;
          el.dispatchEvent(mkP("pointermove", x, y));
          window.dispatchEvent(mkM("mousemove", x, y));
          await wait(40);
        }
        el.dispatchEvent(mkP("pointerup", x0 + dx, y0 + dy));
        window.dispatchEvent(mkM("mouseup", x0 + dx, y0 + dy));
        await wait(220);
      };

      const widthOf = (el: HTMLElement | null) => (el ? Math.round(el.getBoundingClientRect().width) : -1);
      const heightOf = (el: HTMLElement | null) => (el ? Math.round(el.getBoundingClientRect().height) : -1);

      const runTerminalFill = async () => {
        setTerminalOpen(true);
        await wait(2600);
        window.dispatchEvent(new CustomEvent("codeveen-terminal-run", { detail: "seq 1 300" }));
        for (let i = 0; i < 16; i++) {
          await wait(600);
          const vp = q(".xterm-viewport");
          if (vp && vp.scrollHeight > vp.clientHeight + 40) break;
          if (i === 7) window.dispatchEvent(new CustomEvent("codeveen-terminal-run", { detail: "seq 1 300" }));
        }
      };

      const pickLongThread = async () => {
        const rows = qa('[data-testid="threads-list"] [role="button"], aside [role="button"]');
        for (const row of rows.slice(0, 6)) {
          (row as HTMLElement).click();
          await wait(900);
          const msgs = byTestId("thread-messages") || q("main .overflow-y-auto");
          if (msgs && msgs.scrollHeight > msgs.clientHeight + 40) return true;
        }
        return false;
      };

      const resolveFile = async (suffix: string) => {
        const files = await api.listProjectFiles().catch(() => []);
        return files.find((f) => f.path.endsWith(suffix))?.path || `${ws.projectCwd}/${suffix}`;
      };

      const waitFor = async (sel: string, timeoutMs = 10000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          const el = q(sel);
          if (el) return el;
          await wait(300);
        }
        return null;
      };

      const runTest = async () => {
        const scroll: ScrollResult[] = [];
        const drags: Record<string, unknown>[] = [];
        try {
          setView("threads");
          await wait(1800);
          await pickLongThread();
          scroll.push(await testScroller("threads-list", byTestId("threads-list") || qa("aside .overflow-y-auto")[0] || null));
          const msgEl = byTestId("thread-messages") || q("main .overflow-y-auto");
          if (msgEl && msgEl.clientHeight === 0) {
            const chain: string[] = [];
            let n: HTMLElement | null = msgEl;
            while (n && chain.length < 7) {
              chain.push(`${n.tagName}.${(n.className || "").toString().slice(0, 40)} h=${Math.round(n.getBoundingClientRect().height)}`);
              n = n.parentElement;
            }
            log(`layout-dump ${chain.join(" <- ")}`);
          }
          scroll.push(await testScroller("thread-messages", msgEl));
          scroll.push(await testScroller("right-panel", byTestId("rightpanel-scroll") || qa("aside .overflow-y-auto")[1] || null));

          // Sidebar drag (threads panel width).
          const sbHandle = byTestId("sidebar-handle");
          const sbPanel = byTestId("threads-panel") || q("aside");
          if (sbHandle) {
            const w0 = widthOf(sbPanel);
            await drag(sbHandle, 90, 0);
            const w1 = widthOf(sbPanel);
            await drag(sbHandle, -90, 0);
            drags.push({ name: "sidebar", found: true, before: w0, after: w1, changed: w1 !== w0, pass: w1 > w0 + 40 });
          } else drags.push({ name: "sidebar", found: false, pass: false });

          // Right panel drag (left edge: drag left widens).
          const rpHandle = byTestId("rightpanel-handle");
          const rpPanel = byTestId("right-panel") || qa("aside")[1] || null;
          if (rpHandle) {
            const w0 = widthOf(rpPanel);
            await drag(rpHandle, -90, 0);
            const w1 = widthOf(rpPanel);
            await drag(rpHandle, 90, 0);
            drags.push({ name: "right-panel", found: true, before: w0, after: w1, changed: w1 !== w0, pass: w1 > w0 + 40 });
          } else drags.push({ name: "right-panel", found: false, pass: false });

          // Terminal: scrollback + height drag + maximized trap.
          await runTerminalFill();
          const vp = q(".xterm-viewport");
          const vpResult = await testScroller("terminal-viewport", vp);
          if (vp) {
            const rowsText = () => q(".xterm-rows")?.textContent?.slice(0, 40) || "";
            vp.scrollTop = vp.scrollHeight;
            await wait(400);
            const atBottom = rowsText();
            vp.scrollTop = 0;
            await wait(400);
            const atTop = rowsText();
            vpResult.scrollbackMoves = atBottom !== atTop;
            const screen = q(".xterm-screen");
            const rowsBefore = rowsText();
            screen?.dispatchEvent(new WheelEvent("wheel", { deltaY: -360, bubbles: true, cancelable: true }));
            await wait(500);
            vpResult.wheelOnScreenScrolls = rowsText() !== rowsBefore;
            vp?.dispatchEvent(new WheelEvent("wheel", { deltaY: -360, bubbles: true, cancelable: true }));
            await wait(500);
            vpResult.wheelOnViewportScrolls = rowsText() !== rowsBefore;
            vpResult.xtermDom = qa(".xterm-viewport, .xterm-scrollable-element, .xterm-screen").map((n) => `${n.className.split(" ")[0]} sh=${n.scrollHeight} ch=${n.clientHeight} st=${n.scrollTop}`).join(" ; ");
            vpResult.scrollbackTop = atTop;
            vpResult.scrollbackBottom = atBottom;
          }
          scroll.push(vpResult);
          const termHandle = byTestId("terminal-handle") || q('[title^="Drag to resize terminal"]');
          const termRoot = termHandle?.closest("[data-testid='terminal-panel']") as HTMLElement | null || (termHandle?.parentElement as HTMLElement | null);
          if (termHandle) {
            await drag(termHandle, 0, 240);
            const h0 = heightOf(termRoot);
            await drag(termHandle, 0, -110);
            const h1 = heightOf(termRoot);
            drags.push({ name: "terminal-height", found: true, before: h0, after: h1, changed: h1 !== h0, pass: h1 > h0 + 50 });
            const maxBtn = q('[title="Maximize panel"]') as HTMLButtonElement | null;
            if (maxBtn) {
              maxBtn.click();
              await wait(600);
              const hMax = heightOf(termRoot);
              const mainHidden = !!q("main.hidden") || (q("main") ? getComputedStyle(q("main")!).display === "none" : false);
              const h2 = byTestId("terminal-handle") || termHandle;
              await drag(h2, 0, 140);
              const hAfter = heightOf(termRoot);
              const mainBack = q("main") ? getComputedStyle(q("main")!).display !== "none" : false;
              drags.push({ name: "terminal-maximized-drag-restore", found: true, maximizedHeight: hMax, mainHiddenWhenMaximized: mainHidden, afterDragHeight: hAfter, editorRecovered: mainBack, pass: mainBack && hAfter < hMax - 40 });
              const restoreBtn = q('[title="Restore panel size"]') as HTMLButtonElement | null;
              if (restoreBtn && !mainBack) { restoreBtn.click(); await wait(400); }
            }
          } else drags.push({ name: "terminal-height", found: false, pass: false });
          setTerminalOpen(false);
          await wait(500);

          // Editor: explorer + CodeMirror + split.
          setView("editor");
          await wait(1200);
          const appTsx = await resolveFile("desktop/app/src/app/App.tsx");
          const readProbe = await api.readTextFile(appTsx).then((t) => `ok len=${t.length}`).catch((e) => `err ${String(e)}`);
          log(`editor-read ${readProbe}`);
          openFile(appTsx);
          const cmEl = await waitFor(".cm-scroller", 12000);
          if (!cmEl) {
            const sec = q("section");
            log(`editor-dump cm=missing opening=${(sec?.innerText || "").includes("Opening file")} binary=${(sec?.innerText || "").includes("Binary file")} tooLarge=${(sec?.innerText || "").includes("cannot be edited")} text=${(sec?.innerText || "").slice(0, 900).replace(/\n/g, " | ")}`);
          }
          await wait(800);
          scroll.push(await testScroller("explorer", byTestId("explorer-scroll") || q("aside .overflow-y-auto")));
          scroll.push(await testScroller("editor-cm", q(".cm-scroller")));
          const exHandle = byTestId("explorer-handle");
          if (exHandle) {
            const exPanel = byTestId("explorer-panel") || q("aside");
            const w0 = widthOf(exPanel);
            await drag(exHandle, 80, 0);
            const w1 = widthOf(exPanel);
            await drag(exHandle, -80, 0);
            drags.push({ name: "explorer", found: true, before: w0, after: w1, changed: w1 !== w0, pass: w1 > w0 + 40 });
          } else drags.push({ name: "explorer", found: false, pass: false });
          try { localStorage.setItem("codeveen-preview-mode", "split"); } catch { /* ignore */ }
          setView("threads");
          await wait(700);
          setView("editor");
          await wait(900);
          openFile(await resolveFile("desktop/preview-fixture/index.html"));
          await waitFor("iframe", 12000);
          await wait(800);
          scroll.push(await testScroller("html-preview", q("iframe") ? q("iframe")!.parentElement : null));
          const splitHandle = byTestId("split-handle") || q('[title="Drag to resize split"]');
          if (splitHandle) {
            const codeCol = splitHandle.previousElementSibling as HTMLElement | null;
            const w0 = widthOf(codeCol);
            await drag(splitHandle, 90, 0);
            const w1 = widthOf(codeCol);
            drags.push({ name: "editor-split", found: true, before: w0, after: w1, changed: w1 !== w0, pass: Math.abs(w1 - w0) > 40 });
          } else drags.push({ name: "editor-split", found: false, pass: false });

          setView("providers");
          await wait(2200);
          scroll.push(await testScroller("providers", byTestId("providers-scroll") || q("section .overflow-y-auto") || qa(".overflow-y-auto")[0] || null));

          setView("git");
          await wait(2200);
          scroll.push(await testScroller("git-sidebar", byTestId("git-scroll") || q("aside .overflow-y-auto")));
          const diffEl = q("main .overflow-auto");
          scroll.push(diffEl ? await testScroller("git-diff", diffEl) : { name: "git-diff", found: false, skipped: true, note: "no diff open (no file selected)" });

          setView("runs");
          await wait(1800);
          scroll.push(await testScroller("runs", byTestId("runs-scroll") || q("section .overflow-y-auto")));

          setView("seeds");
          await wait(1500);
          scroll.push(await testScroller("seeds", byTestId("seeds-scroll") || q("section .overflow-y-auto")));

          window.dispatchEvent(new CustomEvent("codeveen-open-settings"));
          await wait(900);
          scroll.push(await testScroller("settings", byTestId("settings-scroll") || q(".hardware-panel.overflow-y-auto")));
          (qa("button").find((b) => b.textContent?.trim() === "Close") as HTMLButtonElement | undefined)?.click();
          await wait(400);

          setPalette(true);
          await wait(900);
          scroll.push(await testScroller("palette", byTestId("palette-scroll") || q(".max-h-\\[320px\\]")));
          setPalette(false);
          await wait(300);

          const scrollPass = scroll.every((r) => {
            if (r.skipped === true) return true;
            if (!r.found) return false;
            if (r.name === "terminal-viewport") return r.wheelOnScreenScrolls === true;
            if (r.name === "html-preview") return r.setScrollWorked === true;
            if (r.canScroll === false) return r.setScrollWorked === true && !r.wheelDefaultPrevented;
            return r.setScrollWorked === true && Number(r.grabbableThumbPx ?? 0) >= 7 && !r.wheelDefaultPrevented;
          });
          const dragPass = drags.every((d) => d.pass === true);
          log(`scroll-proof-json ${JSON.stringify({ scenario: "test", scrollPass, dragPass, scroll, drags })}`);
          log(`proof-test-done scrollPass=${scrollPass} dragPass=${dragPass}`);
        } catch (e) {
          log(`proof-test-failed ${String(e)}`);
        }
      };

      const stateReady = async (name: string) => {
        log(`proof-state-ready ${name}`);
        await wait(4500);
      };

      const runStates = async (only?: string) => {
        const want = (n: string) => !only || only === n;
        try {
          if (want("threads-bottom")) {
            setView("threads");
            await wait(1800);
            await pickLongThread();
            const list = byTestId("threads-list") || qa("aside .overflow-y-auto")[0];
            const msgs = byTestId("thread-messages") || q("main .overflow-y-auto");
            if (list) list.scrollTop = list.scrollHeight;
            if (msgs) msgs.scrollTop = msgs.scrollHeight;
            await wait(700);
            await stateReady("threads-bottom");
          }
          if (want("terminal-up")) {
            setView("editor");
            await wait(1000);
            await runTerminalFill();
            const screen = q(".xterm-screen");
            for (let i = 0; i < 5; i++) {
              screen?.dispatchEvent(new WheelEvent("wheel", { deltaY: -420, bubbles: true, cancelable: true }));
              await wait(180);
            }
            await wait(700);
            await stateReady("terminal-up");
          }
          if (want("editor-scrolled")) {
            setTerminalOpen(false);
            setView("editor");
            await wait(1000);
            openFile(await resolveFile("desktop/app/src/app/App.tsx"));
            await waitFor(".cm-scroller", 12000);
            await wait(600);
            const cm = q(".cm-scroller");
            if (cm) cm.scrollTop = Math.round(cm.scrollHeight * 0.4);
            await wait(700);
            await stateReady("editor-scrolled");
          }
          if (want("providers-scrolled")) {
            setView("providers");
            await wait(2200);
            const sc = byTestId("providers-scroll") || qa(".overflow-y-auto")[0];
            // Pick whichever tab actually overflows (providers tab can
            // fit a tall window exactly; MCP/Skills run longer).
            let best: HTMLElement | null = null;
            let bestH = 0;
            for (const label of ["MCP", "Skills", "Providers", "Run"]) {
              const btn = qa("button").find((b) => b.textContent?.trim().startsWith(label)) as HTMLButtonElement | undefined;
              if (!btn || !sc) continue;
              btn.click();
              await wait(900);
              if (sc.scrollHeight > bestH) { bestH = sc.scrollHeight; best = btn; }
              if (sc.scrollHeight > sc.clientHeight + 200) break;
            }
            if (best) { best.click(); await wait(700); }
            if (sc) sc.scrollTop = Math.round(sc.scrollHeight * 0.55);
            log(`providers-state scrollHeight=${sc?.scrollHeight} clientHeight=${sc?.clientHeight} scrollTop=${sc?.scrollTop}`);
            await wait(700);
            await stateReady("providers-scrolled");
          }
          if (want("sidebar-narrow") || want("sidebar-wide")) {
            setView("threads");
            await wait(1500);
            const h = byTestId("sidebar-handle");
            if (h) {
              await drag(h, -220, 0);
              await wait(400);
              await stateReady("sidebar-narrow");
              await drag(h, 340, 0);
              await wait(400);
              await stateReady("sidebar-wide");
              await drag(h, -120, 0);
            }
          }
          if (want("terminal-half") || want("terminal-full")) {
            setView("editor");
            await wait(1000);
            openFile(await resolveFile("desktop/app/src/app/App.tsx"));
            await waitFor(".cm-scroller", 12000);
            await wait(600);
            await runTerminalFill();
            const h = byTestId("terminal-handle") || q('[title^="Drag to resize terminal"]');
            if (h) {
              const root = byTestId("terminal-panel");
              const area = root?.closest("[data-panel-area]") as HTMLElement | null;
              const target = area ? Math.round(area.clientHeight * 0.5) : 380;
              const cur = root ? Math.round(root.getBoundingClientRect().height) : target;
              await drag(h, 0, cur - target);
            }
            await wait(500);
            await stateReady("terminal-half");
            (q('[title="Maximize panel"]') as HTMLButtonElement | null)?.click();
            await wait(700);
            await stateReady("terminal-full");
            const h2 = byTestId("terminal-handle") || h;
            if (h2) await drag(h2, 0, 160);
            await wait(500);
            await stateReady("terminal-restored");
          }
          if (want("rightpanel-wide")) {
            setView("threads");
            await wait(1500);
            const h = byTestId("rightpanel-handle");
            if (h) await drag(h, -170, 0);
            await wait(500);
            await stateReady("rightpanel-wide");
          }
          log("proof-states-done");
        } catch (e) {
          log(`proof-states-failed ${String(e)}`);
        }
      };

      const runReset = async () => {
        const dbl = async (el: HTMLElement | null) => {
          el?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
          await wait(350);
        };
        const collapseTest = async (name: string, hideTitle: string, showTitle: string, panelTestId: string) => {
          const hide = q(`[title^="${hideTitle}"]`) as HTMLButtonElement | null;
          hide?.click();
          await wait(450);
          const hiddenOk = !byTestId(panelTestId);
          const show = q(`[title^="${showTitle}"]`) as HTMLButtonElement | null;
          show?.click();
          await wait(450);
          const shownOk = !!byTestId(panelTestId);
          log(`collapse-test ${name} hide=${hiddenOk} show=${shownOk} pass=${hiddenOk && shownOk}`);
          return hiddenOk && shownOk;
        };
        try {
          setView("threads");
          await wait(1500);
          await dbl(byTestId("sidebar-handle"));
          await dbl(byTestId("rightpanel-handle"));
          const c1 = await collapseTest("sidebar", "Hide sidebar", "Show threads sidebar", "threads-panel");
          const c2 = await collapseTest("right-panel", "Hide side panel", "Show side panel", "right-panel");
          setView("editor");
          await wait(1200);
          await dbl(byTestId("explorer-handle"));
          const c3 = await collapseTest("explorer", "Hide explorer", "Show explorer", "explorer-panel");
          setTerminalOpen(true);
          await wait(1800);
          await dbl(byTestId("terminal-handle"));
          log(`reset-done collapsePass=${c1 && c2 && c3}`);
        } catch (e) {
          log(`reset-failed ${String(e)}`);
        }
        log("proof-states-done");
      };

      if (scenario === "test") void runTest();
      else if (scenario === "all") void runStates();
      else if (scenario === "reset") void runReset();
      else void runStates(scenario);
    }),

    api.onAutotest<string>("autotest-termui", async (htmlPath) => {
      if (autotestOnce.current.has("termui")) return;
      autotestOnce.current.add("termui");
      api.autotestLog("termui-start");
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      try {
        const origCwd = ws.projectCwd;
        const heyrishiDir = `${workParentOf(origCwd)}/heyrishi`;
        await ws.switchWorkspace(heyrishiDir).catch(() => {});
        await wait(1500);
        setTerminalOpen(true);
        await wait(3000);
        window.dispatchEvent(new CustomEvent("codeveen-terminal-run", { detail: "pwd" }));
        await wait(2500);
        await ws.switchWorkspace(origCwd);
        await wait(1500);
        setTerminalOpen(false);
        openFile(htmlPath);
        await wait(4000);
        setTerminalOpen(true);
        await wait(800);
        window.dispatchEvent(new CustomEvent("codeveen-terminal-new"));
        await wait(2500);
        window.dispatchEvent(new CustomEvent("codeveen-terminal-run", { detail: "pwd && ls" }));
        await wait(3000);
        setTerminalOpen(false);
        openFile(`${origCwd}/desktop/preview-fixture/index.html`);
        await wait(3500);
        api.autotestLog("termui-done");
      } catch (e) {
        api.autotestLog(`termui-failed ${String(e)}`);
      }
    }),
    api.onAutotest("autotest-quality", async () => {
      if (autotestOnce.current.has("quality")) return;
      autotestOnce.current.add("quality");
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const log = (s: string) => api.autotestLog(s);
      try {
        log(`quality-boot-ms ${Math.round(performance.now())}`);
        const { searchStore } = await import("../features/search/searchStore");
        const wsInfo = await api.workspaceGet().catch(() => null);
        const root = wsInfo?.current ?? ws.projectCwd;
        if (!root) throw new Error("workspace not loaded yet");
        log(`quality-root ${root}`);
        const sandbox = `${root}/desktop/tests-fixtures/quality-sandbox`;
        // --- sandbox fixture (recreated every run) ---
        await api.createFolder(`${root}/desktop/tests-fixtures`, "quality-sandbox").catch(() => null);
        await api.createFolder(sandbox, "sub").catch(() => null);
        const write = async (path: string, content: string) => {
          await api.createFile(path.replace(/\/[^/]+$/, ""), path.split("/").pop()!).catch(() => null);
          await api.writeTextFile(path, content);
        };
        await write(
          `${sandbox}/alpha.ts`,
          'export const a = "QUALITY_TOKEN_7f3a";\nexport const b = "QUALITY_TOKEN_7f3a";\n// QUALITY_TOKEN_7f3a again\nexport const c = 1;\n',
        );
        await write(`${sandbox}/beta.md`, "# Notes\nQUALITY_TOKEN_7f3a here\nand QUALITY_TOKEN_7f3a there\n");
        await write(`${sandbox}/sub/gamma.ts`, 'const x = "QUALITY_TOKEN_7f3a";\nconst y = "quality_token_7f3a";\n');
        await write(`${sandbox}/delta.txt`, "nothing to find here\n");
        await ws.loadFiles();
        log("quality-sandbox-ready");

        // --- search correctness ---
        const opts = (patch: Partial<import("../shared/types").SearchOptions>): import("../shared/types").SearchOptions => ({
          query: "QUALITY_TOKEN_7f3a",
          case_sensitive: false,
          whole_word: false,
          regex: false,
          max_results: 500,
          include: "**/quality-sandbox/**",
          exclude: null,
          ...patch,
        });
        const ci = await api.searchWorkspace(opts({}));
        log(`quality-search-ci total=${ci.total_matches} files=${ci.files_matched} scanned=${ci.files_scanned} elapsed=${ci.elapsed_ms}`);
        const cs = await api.searchWorkspace(opts({ case_sensitive: true }));
        log(`quality-search-cs total=${cs.total_matches} files=${cs.files_matched}`);
        const rx = await api.searchWorkspace(opts({ query: "QUALITY_TOKEN_\\w+", regex: true, case_sensitive: true }));
        log(`quality-search-rx total=${rx.total_matches} files=${rx.files_matched}`);
        const ww = await api.searchWorkspace(opts({ query: "QUALITY_TOKEN_7f3a", whole_word: true, case_sensitive: true }));
        log(`quality-search-ww total=${ww.total_matches}`);
        const searchOk = ci.total_matches === 7 && ci.files_matched === 3 && cs.total_matches === 6 && rx.total_matches === 6 && ww.total_matches === 6;
        log(`quality-search ${searchOk ? "ok" : "FAIL"}`);

        // --- search UI + screenshot ---
        setView("search");
        searchStore.setQuery("QUALITY_TOKEN_7f3a");
        searchStore.setInclude("**/quality-sandbox/**");
        await searchStore.run();
        await wait(1200);
        searchStore.setCurrent(0);
        await wait(800);
        log("quality-shot-search");
        await wait(2500);

        // --- replace preview + screenshot, then apply ---
        searchStore.setShowReplace(true);
        searchStore.setReplacement("RENAMED_TOKEN_9b2c");
        await searchStore.runPreview();
        await wait(1000);
        log("quality-shot-replace");
        await wait(2500);
        await searchStore.applyReplace((paths) => {
          window.dispatchEvent(new CustomEvent("codeveen-files-changed", { detail: { paths } }));
        });
        await wait(800);
        const alphaAfter = await api.readTextFile(`${sandbox}/alpha.ts`);
        const renamed = (alphaAfter.match(/RENAMED_TOKEN_9b2c/g) ?? []).length;
        const leftover = (alphaAfter.match(/QUALITY_TOKEN_7f3a/g) ?? []).length;
        log(`quality-replace ${renamed === 3 && leftover === 0 ? "ok" : "FAIL"} renamed=${renamed} leftover=${leftover}`);

        // --- explorer ops on sandbox ---
        const stamp = Date.now();
        const created = await api.createFile(sandbox, `explorer-made-${stamp}.ts`);
        await api.writeTextFile(created.path, "export const made = true;\n");
        const renamedRes = await api.renamePath(created.path, `explorer-renamed-${stamp}.ts`);
        const moved = await api.movePath(renamedRes.path, `${sandbox}/sub`);
        const copied = await api.copyPath(moved.path, sandbox);
        const deleted = await api.deletePath(copied.path);
        const restored = await api.restorePath(deleted.path, deleted.rel);
        const onDisk = await api.readTextFile(restored.path);
        log(`quality-explorer ${onDisk.includes("made = true") ? "ok" : "FAIL"} final=${restored.rel}`);
        await ws.loadFiles();
        setView("editor");
        openFile(restored.path);
        await wait(1500);
        log("quality-shot-explorer");
        await wait(2500);

        // --- editor: split + find/replace ---
        openFile(`${sandbox}/alpha.ts`);
        await wait(1200);
        window.dispatchEvent(new CustomEvent("codeveen-editor-command", { detail: { cmd: "split" } }));
        await wait(800);
        window.dispatchEvent(new CustomEvent("codeveen-editor-command", { detail: { cmd: "replace" } }));
        await wait(600);
        const setInput = (el: HTMLInputElement, value: string) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
          setter?.call(el, value);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const findBar = document.querySelector('[data-testid="find-bar"]');
        const inputs = findBar?.querySelectorAll("input");
        if (inputs && inputs.length >= 2) {
          setInput(inputs[0] as HTMLInputElement, "RENAMED_TOKEN_9b2c");
          await wait(500);
          setInput(inputs[1] as HTMLInputElement, "FINAL_TOKEN_1a2b");
          await wait(500);
        }
        log("quality-shot-editor");
        await wait(2500);
        const replaceAllBtn = [...(findBar?.querySelectorAll("button") ?? [])].find((b) =>
          b.textContent?.includes("Replace all"),
        );
        replaceAllBtn?.click();
        await wait(600);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
        await wait(1000);
        const alphaFinal = await api.readTextFile(`${sandbox}/alpha.ts`);
        const finals = (alphaFinal.match(/FINAL_TOKEN_1a2b/g) ?? []).length;
        log(`quality-editor ${finals === 3 ? "ok" : "FAIL"} finals=${finals}`);
        const groupsRaw = localStorage.getItem("codeveen-editor-groups-v2");
        const groupsParsed = groupsRaw ? JSON.parse(groupsRaw) : null;
        log(`quality-groups ${groupsParsed?.groups?.length === 2 ? "ok" : "FAIL"} groups=${groupsParsed?.groups?.length}`);

        // --- palette + settings screenshots ---
        setPalette(true);
        await wait(1000);
        const paletteInput = document.querySelector('[data-testid="palette-input"]') as HTMLInputElement | null;
        if (paletteInput) setInput(paletteInput, "search");
        await wait(800);
        log("quality-shot-palette");
        await wait(2500);
        setPalette(false);
        setSettingsOpen(true);
        await wait(600);
        window.dispatchEvent(new CustomEvent("codeveen-settings-shortcuts"));
        await wait(1200);
        log("quality-shot-settings");
        await wait(2500);
        setSettingsOpen(false);
        log("quality-done");
      } catch (e) {
        log(`quality-failed ${String(e)}`);
      }
    }),
  ];

  return () => {
    unlisteners.forEach((u) => u.then((f) => f()).catch(() => {}));
  };
}
