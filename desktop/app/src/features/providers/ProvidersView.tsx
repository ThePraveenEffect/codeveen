// Providers — connect your own tools, MCP servers and models.
// Tabs: Providers (CLIs, endpoints, bridge, custom commands), MCP Servers
// (stdio tool servers), Skills (audited skill packs), Run (streaming
// multi-agent runs). All data comes from the Rust core via services/tauri;
// in a browser preview it shows a labeled snapshot of real core outputs.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ICONS, Icon } from "../../shared/icons";
import type {
  ApiCheckResult,
  KeyringStatus,
  McpServerInfo,
  McpTool,
  McpToolList,
  Provider,
  ProviderAuth,
  ProviderHealth,
  ProviderInfo,
  SkillInfo,
} from "../../shared/types";
import { notifyProvidersChanged } from "../../services/useProviders";
import * as api from "../../services/tauri";
import { actionableFindings, diagnoseProvider, INSTALL_HINT } from "./diagnose";

type Tab = "providers" | "mcp" | "skills" | "run";

type RunCard = {
  id: string;
  providerId: string;
  providerName: string;
  prompt: string;
  lines: { stream: string; line: string }[];
  state: "running" | "done" | "error";
  detail: string;
};

function StatusDot({ status }: { status: string }) {
  if (status === "signed-out") {
    return <span title="Not signed in" className="inline-block h-[8px] w-[8px] flex-none rounded-full border border-red/80 bg-transparent" />;
  }
  const color =
    status === "connected"
      ? "bg-green"
      : status === "detected"
        ? "bg-amber"
        : status === "offline"
          ? "bg-red"
          : "bg-faint";
  return <span className={`inline-block h-[8px] w-[8px] flex-none rounded-full ${color}`} />;
}

function RiskBadge({ risk, quarantined }: { risk: string; quarantined: boolean }) {
  const styles: Record<string, string> = {
    clean: "border-green/40 bg-green/10 text-green",
    low: "border-blue/40 bg-blue/10 text-blue",
    medium: "border-amber/40 bg-amber/10 text-amber2",
    high: "border-red/40 bg-red/10 text-red",
  };
  return (
    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${styles[risk] || styles.low}`}>
      {quarantined ? "quarantined · high risk" : `${risk} risk`}
    </span>
  );
}

const inputCls =
  "w-full rounded-[7px] border border-line bg-panel2 px-2.5 py-1.5 text-[12px] outline-none placeholder:text-faint focus:border-amber/40";
const btnCls =
  "rounded-[7px] border border-line2 bg-panel3 px-2.5 py-1.5 text-[11px] font-semibold text-ink disabled:opacity-40";
const primaryCls =
  "rounded-[7px] bg-amber px-3 py-1.5 text-[11px] font-bold text-amber-ink disabled:opacity-40";

export function ProvidersView() {
  const [tab, setTab] = useState<Tab>(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    return t === "mcp" || t === "skills" || t === "run" ? t : "providers";
  });
  const [providers, setProviders] = useState<ProviderInfo[]>(() => {
    // Paint the last known list at once; the background refresh replaces it.
    // Sanitised on load: never claim a provider is connected before the
    // core has confirmed it in this run.
    try {
      const raw = localStorage.getItem("codeveen-providers-cache");
      if (!raw) return [];
      return (JSON.parse(raw) as ProviderInfo[]).map((x) => ({
        ...x,
        // Caches written by older builds lack the provider-fix
        // fields; default them so rendering never crashes on
        // undefined (header_names.length etc.).
        key_hint: x.key_hint ?? "",
        endpoint_kind: x.endpoint_kind ?? "",
        header_names: x.header_names ?? [],
        auth_method: x.auth_method ?? "",
        connected: false,
        status: x.status === "not-found" ? "not-found" : "detected",
      }));
    } catch {
      return [];
    }
  });
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>({});
  const [health, setHealth] = useState<Record<string, ProviderHealth>>({});
  const [healthBusy, setHealthBusy] = useState<string | null>(null);
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [snapshotAt, setSnapshotAt] = useState<string | null>(null);
  const [snapshotRunProvider, setSnapshotRunProvider] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunCard[]>([]);
  const runCounter = useRef(0);
  const [auth, setAuth] = useState<Record<string, ProviderAuth>>({});
  const [authBusy, setAuthBusy] = useState<string | null>(null);
  const [apiChecks, setApiChecks] = useState<Record<string, ApiCheckResult>>({});
  const [apiBusy, setApiBusy] = useState<string | null>(null);
  const [authModal, setAuthModal] = useState<AuthModalState | null>(null);
  const [keyring, setKeyring] = useState<KeyringStatus | null>(null);
  const authModalRef = useRef<AuthModalState | null>(null);
  useEffect(() => {
    authModalRef.current = authModal;
  }, [authModal]);

  const refresh = useCallback(async () => {
    try {
      const [ps, ss, sk, v1] = await Promise.all([
        api.providersList(),
        api.mcpListServers().catch(() => [] as McpServerInfo[]),
        api.listSkills().catch(() => [] as SkillInfo[]),
        (api.isTauri ? api.listProviders().catch(() => [] as Provider[]) : Promise.resolve([] as Provider[])),
      ]);
      setProviders(ps);
      setServers(ss);
      setSkills(sk);
      api.providerKeyringStatus().then(setKeyring).catch(() => {});
      const emap: Record<string, boolean> = {};
      v1.forEach((x) => { emap[x.id] = x.enabled; });
      setEnabledMap(emap);
      try { localStorage.setItem("codeveen-providers-cache", JSON.stringify(ps)); } catch { /* storage unavailable */ }
      setError(null);
      api
        .providerAuthStatusAll()
        .then((all) => {
          const map: Record<string, ProviderAuth> = {};
          all.forEach((a) => (map[a.id] = a));
          setAuth(map);
        })
        .catch((e) => setError(`Auth status failed: ${String(e)}`));
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    refresh();
    if (!api.isTauri) {
      api.loadProvidersSnapshot().then((snap) => {
        if (snap) {
          setSnapshotAt(snap.generatedAt);
          setSnapshotRunProvider(snap.run.provider);
        }
      });
      api.loadSnapshotApiChecks().then((checks) => {
        const map: Record<string, ApiCheckResult> = {};
        checks.forEach((c) => (map[c.id] = c));
        setApiChecks(map);
      });
    }
  }, [refresh]);

  useEffect(() => {
    const unlisteners = [
      api.onProviderRunLine((e) => {
        setRuns((prev) =>
          prev.map((r) =>
            r.id === e.run_id
              ? { ...r, lines: [...r.lines.slice(-400), { stream: e.stream, line: e.line }] }
              : r,
          ),
        );
      }),
      api.onProviderRunDone((e) => {
        setRuns((prev) =>
          prev.map((r) =>
            r.id === e.run_id
              ? { ...r, state: e.ok ? "done" : "error", detail: e.detail }
              : r,
          ),
        );
      }),
    ];
    return () => {
      unlisteners.forEach((u) => u.then((f) => f()).catch(() => {}));
    };
  }, []);

  useEffect(() => {
    const unlisteners = [
      api.onProviderAuthLine((e) => {
        setAuthModal((m) => {
          if (!m || m.flowId !== e.flow_id) return m;
          const url = e.url || m.url;
          // "Connect" opens the provider's real login page in the
          // system browser as soon as the CLI prints it (once per
          // flow); the modal keeps Open/Copy buttons for manual use.
          if (url && !m.openedUrl) {
            api.openExternal(url);
          }
          return {
            ...m,
            lines: [...m.lines.slice(-120), e.line],
            url,
            code: e.code || m.code,
            openedUrl: m.openedUrl || !!url,
          };
        });
      }),
      api.onProviderAuthDone((e) => {
        setAuthModal((m) =>
          m && m.flowId === e.flow_id
            ? { ...m, phase: e.ok ? "done-ok" : "done-fail", detail: e.detail }
            : m,
        );
        if (e.ok) {
          // Automatic verification: account check already passed in
          // the core; now a real test ping, shown in the modal.
          api
            .providerApiCheck(e.provider_id, true)
            .then((r) => {
              setApiChecks((prev) => ({ ...prev, [e.provider_id]: r }));
              setAuthModal((m) =>
                m && m.flowId === e.flow_id
                  ? { ...m, verify: r }
                  : m,
              );
            })
            .catch(() => {});
          // The provider's own flow confirmed the sign-in — only now
          // record the grant, then enable.
          api
            .providerRecordGrant(e.provider_id)
            .catch(() => {})
            .then(() => api.setProviderEnabled(e.provider_id, true).catch(() => {}))
            .then(() => { notifyProvidersChanged(); refresh(); });
        } else {
          notifyProvidersChanged();
          refresh();
        }
      }),
    ];
    return () => {
      unlisteners.forEach((u) => u.then((f) => f()).catch(() => {}));
    };
  }, [refresh]);

  const refreshAuth = useCallback(async (id: string) => {
    setAuthBusy(id);
    try {
      const a = await api.providerAuthStatus(id);
      setAuth((prev) => ({ ...prev, [id]: a }));
      return a;
    } catch (e) {
      setError(String(e));
      return null;
    } finally {
      setAuthBusy(null);
    }
  }, []);

  const runApiCheck = useCallback(async (id: string) => {
    setApiBusy(id);
    try {
      const r = await api.providerApiCheck(id, true);
      setApiChecks((prev) => ({ ...prev, [id]: r }));
    } catch (e) {
      setApiChecks((prev) => ({
        ...prev,
        [id]: {
          id,
          ok: false,
          status: "error" as const,
          http_status: 0,
          latency_ms: 0,
          models: [],
          preview: "",
          detail: String(e),
          checked_at: new Date().toISOString(),
        },
      }));
    } finally {
      setApiBusy(null);
    }
  }, []);

  const startAuthFlow = useCallback(
    async (p: ProviderInfo, optionA: string | null, optionB: string | null) => {
      const acceptsInput =
        p.id === "claude-code" ||
        p.id === "codex" ||
        p.id === "antigravity" ||
        (p.id === "opencode" && !!optionA);
      setAuthModal({
        provider: p,
        phase: "running",
        flowId: null,
        acceptsInput,
        lines: [],
        url: null,
        code: null,
        detail: "",
        openedUrl: false,
        verify: null,
        startedAt: Date.now(),
      });
      try {
        const flowId = await api.providerAuthStart(p.id, optionA, optionB);
        setAuthModal((m) => (m && m.provider.id === p.id ? { ...m, flowId } : m));
      } catch (e) {
        setAuthModal((m) =>
          m && m.provider.id === p.id
            ? { ...m, phase: "done-fail", detail: String(e) }
            : m,
        );
      }
    },
    [],
  );

  // Dev-only proof scenarios (CODEVEEN_AUTOTEST=providers2): the
  // harness dispatches window events; screenshots grab on the
  // providers2-ui-*-ready log markers.
  useEffect(() => {
    if (!import.meta.env.DEV || !api.isTauri) return;
    const waitFor = async (fn: () => boolean, secs: number) => {
      const deadline = Date.now() + secs * 1000;
      while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 400));
      }
      return false;
    };
    const scrollToCard = (namePart: string) => {
      const el = Array.from(document.querySelectorAll("div")).find(
        (d) => d.textContent?.includes(namePart) && d.className.includes("craft-card"),
      );
      el?.scrollIntoView({ block: "center" });
    };
    const onScenario = async (ev: Event) => {
      const scenario = (ev as CustomEvent<string>).detail;
      try {
        if (scenario === "connected") {
          for (const id of ["claude-code", "opencode"]) {
            const a = await api.providerAuthStatus(id).catch(() => null);
            if (a && a.state === "authenticated") {
              await api.providerRecordGrant(id).catch(() => {});
              await api.setProviderEnabled(id, true).catch(() => {});
            }
          }
          await refresh();
          await api.providerAuthStatusAll().then((all) => {
            const map: Record<string, ProviderAuth> = {};
            all.forEach((a) => (map[a.id] = a));
            setAuth(map);
          }).catch(() => {});
          api.autotestLog("providers2-ui-connected-ready");
        } else if (scenario === "apikey") {
          const list = await api.providersList();
          const ep = list.find((x) => x.name === "Proof OpenAI-compatible");
          if (ep) {
            const fetched = await api.providerApiCheck(ep.id, false);
            setApiChecks((prev) => ({ ...prev, [ep.id]: fetched }));
            await refresh();
            await new Promise((r) => setTimeout(r, 800));
            const deep = await api.providerApiCheck(ep.id, true);
            setApiChecks((prev) => ({ ...prev, [ep.id]: deep }));
            await refresh();
            scrollToCard("Proof OpenAI-compatible");
            api.autotestLog(`providers2-apikey fetched=${fetched.models.length} deep=${deep.status} preview=${deep.preview.slice(0, 30)}`);
          }
          setTimeout(() => api.autotestLog("providers2-ui-apikey-ready"), 1200);
        } else if (scenario === "error") {
          const list = await api.providersList();
          const ep = list.find((x) => x.name === "Proof bad key");
          if (ep) {
            const r = await api.providerApiCheck(ep.id, true);
            setApiChecks((prev) => ({ ...prev, [ep.id]: r }));
            await refresh();
            scrollToCard("Proof bad key");
            api.autotestLog(`providers2-error status=${r.status} http=${r.http_status}`);
          }
          setTimeout(() => api.autotestLog("providers2-ui-error-ready"), 1200);
        } else if (scenario === "connect") {
          const list = await api.providersList();
          const oc = list.find((x) => x.id === "codex");
          if (oc) {
            await startAuthFlow(oc, null, null);
            const got = await waitFor(() => !!authModalRef.current?.url, 45);
            api.autotestLog(`providers2-connect url=${got ? "yes" : "no"} code=${authModalRef.current?.code ? "yes" : "no"}`);
            setTimeout(() => api.autotestLog("providers2-ui-connect-ready"), 800);
            setTimeout(() => {
              const m = authModalRef.current;
              if (m?.flowId) void api.providerAuthCancel(m.flowId).catch(() => {});
              setAuthModal(null);
            }, 25000);
          }
        } else if (scenario === "devicecode" || scenario === "codex-ready") {
          const list = await api.providersList();
          const cx = list.find((x) => x.id === "codex");
          if (cx) {
            await startAuthFlow(cx, null, null);
            const got = await waitFor(
              () => !!(authModalRef.current?.code && authModalRef.current?.url),
              45,
            );
            api.autotestLog(`providers2-devicecode code=${got ? "yes" : "no"}`);
            setTimeout(() => api.autotestLog("providers2-ui-devicecode-ready"), 800);
            if (scenario === "devicecode") {
              setTimeout(() => {
                const m = authModalRef.current;
                if (m?.flowId) void api.providerAuthCancel(m.flowId).catch(() => {});
                setAuthModal(null);
              }, 30000);
            }
          }
        }
      } catch (e) {
        api.autotestLog(`providers2-ui-${scenario}-failed ${String(e)}`);
      }
    };
    const seen = new Set<string>();
    const guarded = (ev: Event) => {
      const scenario = (ev as CustomEvent<string>).detail;
      if (seen.has(scenario)) return;
      seen.add(scenario);
      api.autotestLog(`providers2-view-scenario ${scenario}`);
      void onScenario(ev);
    };
    window.addEventListener("codeveen-providers2", guarded);
    const pending = (window as unknown as { __providers2Scenario?: string }).__providers2Scenario;
    if (pending) {
      setTimeout(() => guarded(new CustomEvent("codeveen-providers2", { detail: pending })), 800);
    }
    return () => window.removeEventListener("codeveen-providers2", guarded);
  }, [refresh, startAuthFlow]);

  const connectProvider = useCallback(
    async (p: ProviderInfo) => {
      try {
        if (p.kind === "model-endpoint") {
          // Verify the endpoint & API key BEFORE recording a connected grant —
          // never paint a bad key or unreachable server green.
          setApiBusy(p.id);
          try {
            const r = await api.providerApiCheck(p.id, false);
            setApiChecks((prev) => ({ ...prev, [p.id]: r }));
            if (!r.ok) {
              setError(`${p.name}: ${r.detail}`);
              return;
            }
            await api.providerRecordGrant(p.id);
            await api.setProviderEnabled(p.id, true);
            notifyProvidersChanged();
            await refresh();
          } finally {
            setApiBusy(null);
          }
          return;
        }
        if (p.kind === "bridge") {
          await api.providerRecordGrant(p.id);
          await api.setProviderEnabled(p.id, true);
          notifyProvidersChanged();
          await refresh();
          return;
        }
        // CLI providers: Connect = real auth. Already signed in (known
        // from the background auth check — never block the list on a
        // fresh probe) -> grant + enable; otherwise open the sign-in flow.
        const a = auth[p.id];
        if (a && (a.state === "authenticated" || a.state === "reachable")) {
          await api.providerRecordGrant(p.id);
          await api.setProviderEnabled(p.id, true);
          notifyProvidersChanged();
          await refresh();
          return;
        }
        if (p.id === "antigravity") {
          // Real browser verification via `agy usage` (Google eligibility
          // URL streamed into the modal). IDE open remains a fallback.
          await startAuthFlow(p, null, null);
          return;
        }
        if (p.id === "opencode" || p.id === "gemini") {
          setAuthModal({
            provider: p,
            phase: "choice",
            flowId: null,
            acceptsInput: false,
            lines: [],
            url: null,
            code: null,
            detail: "",
            openedUrl: false,
            verify: null,
            startedAt: Date.now(),
          });
        } else if (["claude-code", "codex"].includes(p.id)) {
          await startAuthFlow(p, null, null);
        } else {
          // Custom CLI or anything without a status command: show the
          // sign-in step first, then the confirm step.
          setAuthModal({
            provider: p,
            phase: "signin",
            flowId: null,
            acceptsInput: false,
            lines: [],
            url: null,
            code: null,
            detail: "",
            openedUrl: false,
            verify: null,
            startedAt: Date.now(),
          });
        }
      } catch (e) {
        setError(String(e));
      }
    },
    [auth, refresh, runApiCheck, startAuthFlow],
  );

  const disconnectProvider = useCallback(
    async (p: ProviderInfo) => {
      const note =
        p.kind === "model-endpoint"
          ? `Disconnect ${p.name}? Its API key will be deleted from the OS keyring. The endpoint itself stays listed so you can reconnect with a key.`
          : `Disconnect ${p.name} in CodeVeen? CodeVeen stops using it. The ${p.name} sign-in on this PC is not touched — use "Sign out of CLI" for that.`;
      if (!window.confirm(note)) return;
      try {
        await api.providerDisconnect(p.id);
        notifyProvidersChanged();
        await refresh();
      } catch (e) {
        setError(String(e));
      }
    },
    [refresh],
  );

  // The user confirms they signed in inside the tool itself (Antigravity,
  // Gemini, custom CLIs — none expose a status command CodeVeen can poll).
  // The grant is recorded only on this explicit confirmation, and only
  // after the sign-in step was shown first (phase "signin" -> "confirm").
  // A sign-in page merely loading is never proof.
  const confirmGrant = useCallback(
    async (p: ProviderInfo) => {
      try {
        await api.providerRecordGrant(p.id);
        await api.setProviderEnabled(p.id, true);
        notifyProvidersChanged();
        await refresh();
        setAuthModal(null);
      } catch (e) {
        setError(String(e));
      }
    },
    [refresh],
  );

  const toggleProvider = useCallback(
    async (p: ProviderInfo) => {
      try {
        await api.setProviderEnabled(p.id, !enabledMap[p.id]);
        notifyProvidersChanged();
        await refresh();
      } catch (e) {
        setError(String(e));
      }
    },
    [enabledMap, refresh],
  );

  const logoutProvider = useCallback(
    async (p: ProviderInfo) => {
      let optionA: string | null = null;
      if (p.id === "opencode") {
        const cred = window.prompt(
          "Which OpenCode credential should be removed? Enter the provider id (e.g. anthropic, github-copilot, openrouter).",
        );
        if (!cred) return;
        optionA = cred.trim();
      }
      const ok = window.confirm(
        `Sign out of ${p.name} itself? This removes the CLI stored credentials on this PC. Disconnect (CodeVeen-only) does not do this.`,
      );
      if (!ok) return;
      try {
        const a = await api.providerLogout(p.id, optionA);
        setAuth((prev) => ({ ...prev, [p.id]: a }));
        notifyProvidersChanged();
        await refresh();
      } catch (e) {
        setError(String(e));
      }
    },
    [refresh],
  );


  const checkHealth = useCallback(async (id: string) => {
    setHealthBusy(id);
    try {
      const h = await api.providerHealth(id);
      setHealth((prev) => ({ ...prev, [id]: h }));
    } catch (e) {
      setHealth((prev) => ({
        ...prev,
        [id]: { id, ok: false, detail: String(e), models: [], latency_ms: 0 },
      }));
    } finally {
      setHealthBusy(null);
    }
  }, []);

  const startRun = useCallback(
    async (providerId: string, prompt: string, model: string | null) => {
      const provider = providers.find((p) => p.id === providerId);
      const id = `run-${Date.now()}-${++runCounter.current}`;
      setRuns((prev) => [
        {
          id,
          providerId,
          providerName: provider?.name || providerId,
          prompt,
          lines: [],
          state: "running",
          detail: "",
        },
        ...prev,
      ]);
      try {
        await api.providerRun(id, providerId, prompt, model);
      } catch (e) {
        setRuns((prev) =>
          prev.map((r) => (r.id === id ? { ...r, state: "error", detail: String(e) } : r)),
        );
      }
    },
    [providers],
  );

  const tabs: { id: Tab; label: string; badge?: number }[] = [
    { id: "providers", label: "Providers", badge: providers.filter((p) => p.connected).length },
    { id: "mcp", label: "MCP Servers", badge: servers.length },
    { id: "skills", label: "Skills", badge: skills.filter((s) => s.enabled).length },
    { id: "run", label: "Run", badge: runs.filter((r) => r.state === "running").length || undefined },
  ];

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      <div className="flex h-[42px] items-center gap-2.5 border-b border-line bg-panel px-4">
        <span className="text-amber2">
          <Icon d={ICONS.plug} size={15} />
        </span>
        <h1 className="text-[13.5px] font-semibold">Providers</h1>
        <span className="hidden text-[11.5px] text-faint sm:inline">
          Connect your own tools — nothing is connected until you connect it.
        </span>
        <button type="button" onClick={refresh} className={`${btnCls} ml-auto flex items-center gap-1.5`}>
          <Icon d={ICONS.refresh} size={12} /> Rescan
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1 border-b border-line bg-panel px-4 py-1.5">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-[7px] px-3 py-1.5 text-[12px] font-semibold ${tab === t.id ? "bg-amber/10 text-amber2" : "text-muted hover:bg-panel2 hover:text-ink"}`}
          >
            {t.label}
            {t.badge !== undefined && t.badge > 0 && (
              <span className="ml-1.5 text-[10px] text-faint">{t.badge}</span>
            )}
          </button>
        ))}
        <span className="ml-auto hidden text-[11px] text-faint sm:inline">
          {providers.filter((p) => p.connected).length} connected
        </span>
      </div>

      {!api.isTauri && (
        <div className="border-b border-amber/30 bg-amber/10 px-4 py-1.5 text-[11.5px] text-amber2">
          Browser preview — showing real data captured from this PC's CodeVeen core
          {snapshotAt ? ` at ${snapshotAt}` : ""}. Open the desktop app for live control.
        </div>
      )}
      {error && (
        <div className="flex items-center gap-2 border-b border-red/30 bg-red/10 px-4 py-1.5 text-[12px] text-red">
          {error}
          <button onClick={() => setError(null)} className="ml-auto text-[11px]">Dismiss</button>
        </div>
      )}

      <div tabIndex={0} data-scroll data-testid="providers-scroll" className="min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none">
        {tab === "providers" && (
          <ProvidersTab
            keyring={keyring}
            providers={providers}
            auth={auth}
            authBusy={authBusy}
            apiChecks={apiChecks}
            apiBusy={apiBusy}
            enabledMap={enabledMap}
            onConnect={connectProvider}
            onDisconnect={disconnectProvider}
            onLogout={logoutProvider}
            onRefreshAuth={refreshAuth}
            onToggle={toggleProvider}
            onApiCheck={runApiCheck}
            onApiCheckResult={(id, r) => setApiChecks((prev) => ({ ...prev, [id]: r }))}
            onChanged={() => { notifyProvidersChanged(); void refresh(); }}
            onError={setError}
          />
        )}
        {tab === "mcp" && (
          <McpTab servers={servers} onChanged={refresh} onError={setError} />
        )}
        {tab === "skills" && (
          <SkillsTab skills={skills} onChanged={refresh} onError={setError} />
        )}
        {tab === "run" && (
          <RunTab
            defaultProviderId={snapshotRunProvider}
            providers={providers}
            health={health}
            healthBusy={healthBusy}
            runs={runs}
            onRun={startRun}
            onHealth={checkHealth}
          />
        )}
      </div>
      {authModal && (
        <AuthModal
          modal={authModal}
          onStart={(a, b) => startAuthFlow(authModal.provider, a, b)}
          onInput={(text) => {
            if (authModal.flowId) {
              api.providerAuthInput(authModal.flowId, text).catch((e) => setError(String(e)));
            }
          }}
          onCancel={() => {
            if (authModal.flowId) {
              api.providerAuthCancel(authModal.flowId).catch(() => {});
            }
            setAuthModal((m) => (m ? { ...m, phase: "done-fail", detail: "cancelled" } : m));
          }}
          onGeminiKey={async (key) => {
            try {
              const a = await api.providerGeminiSetKey(key);
              setAuth((prev) => ({ ...prev, gemini: a }));
              if (a.state === "authenticated") {
                await api.setProviderEnabled("gemini", true);
                setAuthModal((m) =>
                  m ? { ...m, phase: "done-ok", detail: "API key saved in the OS keyring — Gemini is connected" } : m,
                );
                await refresh();
              } else {
                setAuthModal((m) =>
                  m ? { ...m, phase: "done-fail", detail: a.detail } : m,
                );
              }
            } catch (e) {
              setError(String(e));
            }
          }}
          onSwitchToAntigravity={() => {
            const agy = providers.find((x) => x.id === "antigravity");
            setAuthModal(null);
            if (agy) void connectProvider(agy);
          }}
          onConfirm={() => confirmGrant(authModal.provider)}
          onOpenTerminal={async () => {
            try {
              await api.providerOpenTerminal(authModal.provider.id);
              setAuthModal((m) => (m ? { ...m, phase: "signin" } : m));
            } catch (e) {
              setError(String(e));
            }
          }}
          onSigninDone={() => setAuthModal((m) => (m ? { ...m, phase: "confirm" } : m))}
          onOpenProvider={async () => {
            try {
              await api.providerOpenAntigravity();
            } catch (e) {
              setError(String(e));
            }
          }}
          onClose={() => setAuthModal(null)}
        />
      )}
    </section>
  );
}


// ---------------- Providers tab ----------------

const ENDPOINT_PRESETS: { name: string; url: string; kind: string }[] = [
  { name: "OpenAI", url: "https://api.openai.com/v1", kind: "openai" },
  { name: "OpenRouter", url: "https://openrouter.ai/api/v1", kind: "openai" },
  { name: "Groq", url: "https://api.groq.com/openai/v1", kind: "openai" },
  { name: "Together", url: "https://api.together.xyz/v1", kind: "openai" },
  { name: "Anthropic", url: "https://api.anthropic.com", kind: "anthropic" },
  { name: "Ollama (local)", url: "http://localhost:11434", kind: "openai" },
  { name: "LM Studio (local)", url: "http://localhost:1234", kind: "openai" },
];

const PROVIDER_MARK: Record<string, { mark: string; fg: string; bg: string; border: string }> = {
  "claude-code": { mark: "Cl", fg: "#f07a5c", bg: "rgba(228,90,58,0.15)", border: "rgba(228,90,58,0.35)" },
  codex: { mark: "Co", fg: "#93c5fd", bg: "rgba(59,130,246,0.15)", border: "rgba(59,130,246,0.35)" },
  opencode: { mark: "Op", fg: "#6ee7b7", bg: "rgba(16,185,129,0.15)", border: "rgba(16,185,129,0.35)" },
  antigravity: { mark: "An", fg: "#5eead4", bg: "rgba(20,184,166,0.15)", border: "rgba(20,184,166,0.35)" },
  gemini: { mark: "Ge", fg: "#c4b5fd", bg: "rgba(139,92,246,0.15)", border: "rgba(139,92,246,0.35)" },
  aider: { mark: "Ai", fg: "#d4d4d8", bg: "rgba(113,113,122,0.15)", border: "rgba(113,113,122,0.35)" },
};

// Clickable brand mark: clicking it starts that provider's own sign-in.
// CodeVeen's own monograms — not the providers' logos or look.
function ProviderIcon({ p, onClick }: { p: ProviderInfo; onClick?: () => void }) {
  const m = PROVIDER_MARK[p.id] ?? { mark: p.name.slice(0, 2), fg: "#a1a1aa", bg: "rgba(113,113,122,0.15)", border: "rgba(113,113,122,0.35)" };
  const style = { color: m.fg, backgroundColor: m.bg, borderColor: m.border };
  const cls = "flex h-9 w-9 flex-none items-center justify-center rounded-[9px] border text-[13px] font-bold";
  if (onClick && !p.connected) {
    return (
      <button type="button" title={`Sign in to ${p.name}`} onClick={onClick} className={`${cls} hover:brightness-125`} style={style}>
        {m.mark}
      </button>
    );
  }
  return (
    <span className={cls} title={p.name} style={style}>
      {m.mark}
    </span>
  );
}

// Plain words only: connected means the user granted it in CodeVeen.
// The auth probe is background detail — it never overrides the grant.
function authLabel(a: ProviderAuth | undefined, p: ProviderInfo): { text: string; cls: string } {
  if (p.connected) {
    if (a?.state === "not-authenticated") {
      return { text: "Connected in CodeVeen, signed out of CLI", cls: "text-amber" };
    }
    return { text: a?.account ? `Connected as ${a.account}` : "Connected", cls: "text-green" };
  }
  if (p.status === "not-found") return { text: "Not installed", cls: "text-faint" };
  return { text: "Not connected", cls: "text-muted" };
}

function authDotState(a: ProviderAuth | undefined, p: ProviderInfo): string {
  // Green = CodeVeen grant (connected).
  // Amber = CLI signed in on PC, not yet granted in CodeVeen.
  // Hollow red ring = installed but signed out.
  // Solid red = unreachable / offline.
  if (p.connected) return "connected";
  if (!a) return p.status;
  if (a.state === "authenticated" || a.state === "reachable") return "detected";
  if (a.state === "not-authenticated") return "signed-out";
  if (a.state === "unreachable") return "offline";
  return p.status;
}

function isExposedRemoteHttp(url: string): boolean {
  const u = url.trim().toLowerCase();
  if (!u.startsWith("http://")) return false;
  const host = u.slice("http://".length).split("/")[0]?.split(":")[0] ?? "";
  return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]";
}

function ProvidersTab({
  keyring,
  providers,
  auth,
  authBusy,
  apiChecks,
  apiBusy,
  enabledMap,
  onConnect,
  onDisconnect,
  onLogout,
  onRefreshAuth,
  onToggle,
  onApiCheck,
  onApiCheckResult,
  onChanged,
  onError,
}: {
  keyring: KeyringStatus | null;
  providers: ProviderInfo[];
  auth: Record<string, ProviderAuth>;
  authBusy: string | null;
  apiChecks: Record<string, ApiCheckResult>;
  apiBusy: string | null;
  enabledMap: Record<string, boolean>;
  onConnect: (p: ProviderInfo) => void;
  onDisconnect: (p: ProviderInfo) => void;
  onLogout: (p: ProviderInfo) => void;
  onRefreshAuth: (id: string) => void;
  onToggle: (p: ProviderInfo) => void;
  onApiCheck: (id: string) => void;
  onApiCheckResult: (id: string, r: ApiCheckResult) => void;
  onChanged: () => void;
  onError: (e: string) => void;
}) {
  const [epName, setEpName] = useState("");
  const [epUrl, setEpUrl] = useState("");
  const [epModel, setEpModel] = useState("");
  const [epKey, setEpKey] = useState("");
  const [epKind, setEpKind] = useState("openai");
  const [epHeaders, setEpHeaders] = useState("");
  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editUrl, setEditUrl] = useState("");
  const [editModel, setEditModel] = useState("");
  const [editKind, setEditKind] = useState("openai");
  const [editHeaders, setEditHeaders] = useState("");
  const [fetchBusy, setFetchBusy] = useState<string | null>(null);
  const [liveModels, setLiveModels] = useState<Record<string, string[]>>({});
  const [moreId, setMoreId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const parseHeaders = (text: string): [string, string][] =>
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf(":");
        return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] as [string, string] : [l, ""] as [string, string];
      });

  const fetchModels = async (p: ProviderInfo) => {
    setFetchBusy(p.id);
    try {
      if (p.kind === "model-endpoint") {
        const r = await api.providerApiCheck(p.id, false);
        onApiCheckResult(p.id, r);
        if (r.models.length > 0) {
          setLiveModels((m) => ({ ...m, [p.id]: r.models }));
        }
      } else {
        const models = await api.providerListModels(p.id);
        setLiveModels((m) => ({ ...m, [p.id]: models }));
      }
    } catch (e) {
      onError(String(e));
    } finally {
      setFetchBusy(null);
    }
  };
  const [cliName, setCliName] = useState("");
  const [cliCmd, setCliCmd] = useState("");
  const [cliArgs, setCliArgs] = useState("{prompt}");
  const [cliStdin, setCliStdin] = useState(false);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});

  const splitArgs = (text: string) =>
    text.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((a) => a.replace(/^"|"$/g, "")) ?? [];

  const listed = providers.filter((p) => p.id !== "muse-bridge" && p.id !== "local" && p.kind !== "bridge");
  const clis = listed.filter((p) => p.kind === "cli");
  const endpoints = listed.filter((p) => p.kind === "model-endpoint");

  return (
    <div className="mx-auto max-w-[920px]">
      <div className="mb-3 rounded-[11px] border border-line bg-panel2/60 px-3.5 py-2.5 text-[12px] leading-relaxed text-muted">
        Connect Claude Code, Codex, Antigravity, OpenCode, or an API endpoint. Native agents only —
        third-party bridge plugins may land later; they are not built into CodeVeen.
      </div>
      {keyring && (!keyring.available || keyring.plaintext_present) && (
        <div
          className="mb-3 rounded-[11px] border border-red/30 bg-red/5 px-4 py-2.5 text-[12px] leading-relaxed text-red"
          data-testid="keyring-status"
        >
          {!keyring.available ? (
            <>
              <span className="font-semibold">OS keyring unavailable:</span> {keyring.detail}
              {" "}Unlock gnome-keyring, then save keys again.
            </>
          ) : (
            <>A legacy plaintext key file still exists — it will be migrated on next save.</>
          )}
        </div>
      )}

      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-[11px] font-bold tracking-[0.14em] text-muted">PROVIDERS</h2>
        <span className="text-[11px] text-faint">{clis.length} CLIs · {endpoints.length} endpoints</span>
        <button type="button" className={`${btnCls} ml-auto`} onClick={() => setAddOpen((v) => !v)}>
          {addOpen ? "Hide add" : "Add endpoint / CLI"}
        </button>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {listed.map((p) => {
          const a = auth[p.id];
          const chk = apiChecks[p.id];
          const label = authLabel(a, p);
          const notInstalled = a?.state === "not-installed" || p.status === "not-found";
          const isCli = p.kind === "cli";
          const findings = diagnoseProvider(p, a, chk);
          const problems = actionableFindings(findings);
          const canLogout = isCli && a?.state === "authenticated" && ["claude-code", "codex", "opencode", "gemini", "antigravity"].includes(p.id);
          const pingBlocked = isCli && !p.connected;
          const account = a?.account || "";
          const models = liveModels[p.id] || chk?.models || p.models || [];
          const showMore = moreId === p.id;
          return (
            <div key={p.id} className="craft-card rounded-[11px] px-3.5 py-3">
              <div className="flex items-center gap-2">
                <ProviderIcon p={p} onClick={notInstalled ? undefined : () => onConnect(p)} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <StatusDot status={authDotState(a, p)} />
                    <span className="truncate text-[13px] font-semibold">{p.name}</span>
                    {p.version ? <span className="shrink-0 text-[10.5px] text-faint">{p.version}</span> : null}
                  </div>
                  <div className={`truncate text-[11px] ${label.cls}`}>
                    {label.text}
                    {account && !label.text.includes(account) ? ` · ${account}` : ""}
                    {!account && p.kind === "model-endpoint" ? ` · ${p.endpoint_kind === "anthropic" ? "Anthropic" : "OpenAI-compat"}` : ""}
                  </div>
                </div>
              </div>
              {p.kind === "model-endpoint" && (
                <div className="mt-1 flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-faint" title={p.detail}>
                    {p.detail}
                  </span>
                  {isExposedRemoteHttp(p.detail) && (
                    <span
                      title="This endpoint uses unencrypted HTTP on a non-localhost host. Prefer HTTPS or bind to 127.0.0.1."
                      className="flex-none rounded border border-red/40 bg-red/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-red"
                    >
                      ⚠ Exposed HTTP
                    </span>
                  )}
                </div>
              )}
              {problems.length > 0 && (
                <div data-testid={`provider-diagnosis-${p.id}`} className="mt-2 text-[11.5px] leading-snug text-amber2">
                  {problems[0].title}
                  {problems.length > 1 && <span className="text-faint"> · +{problems.length - 1} more</span>}
                </div>
              )}
              {notInstalled && INSTALL_HINT[p.id] && (
                <div className="mt-1.5 rounded-[7px] border border-line bg-panel2 px-2.5 py-1.5 font-mono text-[10.5px] text-muted">
                  {INSTALL_HINT[p.id]}
                </div>
              )}
              {chk && !chk.ok && (
                <div className="mt-2 rounded-[7px] border border-red/25 bg-red/5 px-2.5 py-1.5 text-[11.5px] text-red">
                  {chk.detail}
                  <button className="ml-2 font-bold underline" onClick={() => onApiCheck(p.id)} disabled={apiBusy === p.id}>
                    Retry
                  </button>
                </div>
              )}
              {models.length > 0 && (
                <div className="mt-2 flex items-center gap-1.5">
                  {p.kind === "model-endpoint" ? (
                    <select
                      className={inputCls}
                      value={p.models[0] || models[0]}
                      onChange={async (e) => {
                        try {
                          await api.providerEndpointUpdate(p.id, p.name, p.detail, e.target.value, p.endpoint_kind || "openai");
                          onChanged();
                        } catch (err) {
                          onError(String(err));
                        }
                      }}
                      title="Default model for runs"
                    >
                      {models.map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  ) : (
                    <select className={inputCls} defaultValue={models[0]} title="Models from this provider (live)">
                      {models.slice(0, 80).map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  )}
                  <span className="flex-none text-[10.5px] text-faint">{models.length}</span>
                </div>
              )}
              {p.kind === "model-endpoint" && showMore && (
                <div className="mt-2 flex items-center gap-1.5">
                  <input
                    type="password"
                    className={inputCls}
                    placeholder={p.has_key ? `Key saved (${p.key_hint}) — type to replace` : "API key (optional for local)"}
                    value={keyDrafts[p.id] || ""}
                    onChange={(e) => setKeyDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                  />
                  <button
                    className={btnCls}
                    onClick={async () => {
                      try {
                        await api.providerSetKey(p.id, keyDrafts[p.id] || "");
                        setKeyDrafts((d) => ({ ...d, [p.id]: "" }));
                        onChanged();
                        onRefreshAuth(p.id);
                      } catch (e) {
                        onError(String(e));
                      }
                    }}
                  >
                    Save
                  </button>
                </div>
              )}
              {p.kind === "model-endpoint" && editId === p.id && (
                <div className="mt-2 flex flex-col gap-1.5 rounded-[8px] border border-line bg-panel2 px-2.5 py-2">
                  <input className={inputCls} placeholder="Name" value={editName} onChange={(e) => setEditName(e.target.value)} />
                  <input className={inputCls} placeholder="Base URL" value={editUrl} onChange={(e) => setEditUrl(e.target.value)} />
                  <div className="flex gap-1.5">
                    <select className={inputCls} value={editKind} onChange={(e) => setEditKind(e.target.value)}>
                      <option value="openai">OpenAI-compatible</option>
                      <option value="anthropic">Anthropic-compatible</option>
                    </select>
                    <input className={inputCls} placeholder="Default model" value={editModel} onChange={(e) => setEditModel(e.target.value)} />
                  </div>
                  <textarea
                    className={`${inputCls} font-mono`}
                    rows={2}
                    placeholder={"Custom headers, one per line — Name: value"}
                    value={editHeaders}
                    onChange={(e) => setEditHeaders(e.target.value)}
                  />
                  <div className="flex gap-1.5">
                    <button
                      className={primaryCls}
                      onClick={async () => {
                        try {
                          await api.providerEndpointUpdate(p.id, editName, editUrl, editModel, editKind);
                          await api.providerEndpointSetHeaders(p.id, parseHeaders(editHeaders));
                          setEditId(null);
                          setEditHeaders("");
                          onChanged();
                          onRefreshAuth(p.id);
                        } catch (err) {
                          onError(String(err));
                        }
                      }}
                    >
                      Save endpoint
                    </button>
                    <button className={btnCls} onClick={() => setEditId(null)}>Cancel</button>
                  </div>
                </div>
              )}
              <div className="relative mt-2.5 flex flex-wrap items-center gap-1.5">
                {p.connected ? (
                  <button className={btnCls} onClick={() => onDisconnect(p)}>
                    Disconnect
                  </button>
                ) : (
                  <button
                    className={notInstalled ? btnCls : primaryCls}
                    disabled={notInstalled}
                    onClick={() => onConnect(p)}
                  >
                    {p.kind === "model-endpoint" ? "Connect" : "Sign in"}
                  </button>
                )}
                <button
                  className={btnCls}
                  disabled={fetchBusy === p.id || notInstalled}
                  onClick={() => fetchModels(p)}
                  title="List models in real time"
                >
                  {fetchBusy === p.id ? "Models…" : "Models"}
                </button>
                <button
                  className={btnCls}
                  onClick={() => setMoreId(showMore ? null : p.id)}
                >
                  {showMore ? "Less" : "More"}
                </button>
                {showMore && (
                  <div className="mt-1 flex w-full flex-wrap gap-1.5">
                    <button className={btnCls} onClick={() => onToggle(p)}>
                      {enabledMap[p.id] ? "Enabled" : "Disabled"}
                    </button>
                    <button className={btnCls} disabled={authBusy === p.id} onClick={() => onRefreshAuth(p.id)}>
                      Refresh
                    </button>
                    <button
                      className={btnCls}
                      disabled={authBusy === p.id || apiBusy === p.id || notInstalled}
                      onClick={() => { onRefreshAuth(p.id); onApiCheck(p.id); }}
                    >
                      Diagnose
                    </button>
                    <button
                      className={btnCls}
                      disabled={apiBusy === p.id || notInstalled || pingBlocked}
                      onClick={() => onApiCheck(p.id)}
                    >
                      Test ping
                    </button>
                    {p.kind === "model-endpoint" && (
                      <button
                        className={btnCls}
                        onClick={() => {
                          setEditId(editId === p.id ? null : p.id);
                          setEditName(p.name);
                          setEditUrl(p.detail);
                          setEditModel(p.models[0] || "");
                          setEditKind(p.endpoint_kind || "openai");
                          setEditHeaders("");
                        }}
                      >
                        Edit
                      </button>
                    )}
                    {p.id === "antigravity" && (
                      <button className={btnCls} onClick={() => api.providerOpenAntigravity().catch((e) => onError(String(e)))}>
                        Open IDE
                      </button>
                    )}
                    {canLogout && (
                      <button className={`${btnCls} text-amber2`} onClick={() => onLogout(p)}>
                        Sign out of CLI
                      </button>
                    )}
                    {!p.builtin && (
                      <button
                        className={`${btnCls} text-red`}
                        onClick={async () => {
                          try {
                            await api.providerRemove(p.id);
                            onChanged();
                          } catch (e) {
                            onError(String(e));
                          }
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {addOpen && <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-[11px] border border-line bg-panel px-4 py-3">
          <div className="text-[13px] font-semibold">Add model endpoint</div>
          <p className="mt-0.5 text-[11.5px] text-muted">
            OpenAI-compatible or Anthropic-compatible APIs — hosted (OpenAI, OpenRouter, Groq,
            Together, Anthropic) or local (Ollama, LM Studio, vLLM). Keys go to the OS keyring.
          </p>
          <div className="mt-2 flex flex-wrap gap-1">
            {ENDPOINT_PRESETS.map((preset) => (
              <button
                key={preset.name}
                className="rounded-full border border-line bg-panel2 px-2 py-0.5 text-[10.5px] font-semibold text-muted hover:text-ink"
                onClick={() => {
                  setEpName(preset.name);
                  setEpUrl(preset.url);
                  setEpKind(preset.kind);
                }}
              >
                {preset.name}
              </button>
            ))}
          </div>
          <div className="mt-2.5 flex flex-col gap-1.5">
            <input className={inputCls} placeholder="Name — e.g. My GPU box" value={epName} onChange={(e) => setEpName(e.target.value)} />
            <input className={inputCls} placeholder="Base URL — https://api.openai.com/v1 or http://localhost:11434" value={epUrl} onChange={(e) => setEpUrl(e.target.value)} />
            <div className="flex gap-1.5">
              <select className={inputCls} value={epKind} onChange={(e) => setEpKind(e.target.value)} title="API shape">
                <option value="openai">OpenAI-compatible</option>
                <option value="anthropic">Anthropic-compatible</option>
              </select>
              <input className={inputCls} placeholder="Default model (optional)" value={epModel} onChange={(e) => setEpModel(e.target.value)} />
            </div>
            <input className={inputCls} type="password" placeholder="API key (optional for local servers) — saved in the OS keyring" value={epKey} onChange={(e) => setEpKey(e.target.value)} />
            <textarea
              className={`${inputCls} font-mono`}
              rows={2}
              placeholder={"Custom headers (optional), one per line — Name: value"}
              value={epHeaders}
              onChange={(e) => setEpHeaders(e.target.value)}
            />
            <button
              className={primaryCls}
              onClick={async () => {
                try {
                  const addedName = epName.trim();
                  const list = await api.providerAddEndpoint(epName, epUrl, epModel, epKey, epKind, parseHeaders(epHeaders));
                  setEpName(""); setEpUrl(""); setEpModel(""); setEpKey(""); setEpHeaders("");
                  onChanged();
                  // Fetch models right away so the card can offer a picker.
                  const added = list.find((x) => x.name === addedName);
                  if (added) void fetchModels(added);
                } catch (e) {
                  onError(String(e));
                }
              }}
            >
              Add endpoint
            </button>
          </div>
        </div>

        <div className="rounded-[11px] border border-line bg-panel px-4 py-3">
          <div className="text-[13px] font-semibold">Add custom CLI provider</div>
          <p className="mt-0.5 text-[11.5px] text-muted">
            Any command that takes a prompt. Use {"{prompt}"} in args, or send the prompt on stdin.
          </p>
          <div className="mt-2.5 flex flex-col gap-1.5">
            <input className={inputCls} placeholder="Name — e.g. My Agent" value={cliName} onChange={(e) => setCliName(e.target.value)} />
            <input className={inputCls} placeholder="Command — e.g. my-agent (single program)" value={cliCmd} onChange={(e) => setCliCmd(e.target.value)} />
            <input className={inputCls} placeholder="Args — e.g. run {prompt}" value={cliArgs} onChange={(e) => setCliArgs(e.target.value)} />
            <label className="flex items-center gap-2 text-[11.5px] text-muted">
              <input type="checkbox" checked={cliStdin} onChange={(e) => setCliStdin(e.target.checked)} />
              Send prompt on stdin instead
            </label>
            <button
              className={primaryCls}
              onClick={async () => {
                try {
                  await api.providerAddCustom(cliName, cliCmd, splitArgs(cliArgs), cliStdin);
                  setCliName(""); setCliCmd(""); setCliArgs("{prompt}"); setCliStdin(false);
                  onChanged();
                } catch (e) {
                  onError(String(e));
                }
              }}
            >
              Add provider
            </button>
          </div>
        </div>
      </div>}

      <p className="mt-4 text-[11.5px] leading-relaxed text-faint">
        Sign-in opens the provider&apos;s real browser / device-code flow. Keys stay in the OS keyring.
        Disconnect stops CodeVeen using a provider; &quot;Sign out of CLI&quot; ends the CLI session itself.
      </p>
    </div>
  );
}

// ---------------- Auth modal ----------------

type AuthModalState = {
  provider: ProviderInfo;
  phase: "choice" | "signin" | "confirm" | "running" | "done-ok" | "done-fail";
  flowId: string | null;
  acceptsInput: boolean;
  lines: string[];
  url: string | null;
  code: string | null;
  detail: string;
  /** The login URL was auto-opened in the system browser. */
  openedUrl: boolean;
  /** Post-login verification ping result (null while pending). */
  verify: ApiCheckResult | null;
  startedAt: number;
};

const OPENCODE_COMMON = ["anthropic", "openai", "google", "openrouter", "github-copilot", "mistral", "groq", "deepseek"];

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      className={btnCls}
      onClick={async () => {
        const ok = await api.copyText(text);
        setState(ok ? "copied" : "failed");
        setTimeout(() => setState("idle"), 1800);
      }}
    >
      {state === "copied" ? "Copied ✓" : state === "failed" ? "Copy failed — select the text" : label || "Copy"}
    </button>
  );
}

function AuthModal({
  modal,
  onStart,
  onInput,
  onCancel,
  onGeminiKey,
  onSwitchToAntigravity,
  onConfirm,
  onOpenTerminal: _onOpenTerminal,
  onSigninDone,
  onOpenProvider,
  onClose,
}: {
  modal: AuthModalState;
  onStart: (optionA: string | null, optionB: string | null) => void;
  onInput: (text: string) => void;
  onCancel: () => void;
  onGeminiKey: (key: string) => void;
  onSwitchToAntigravity?: () => void;
  onConfirm: () => void;
  onOpenTerminal: () => void;
  onSigninDone: () => void;
  onOpenProvider: () => void;
  onClose: () => void;
}) {
  const p = modal.provider;
  const [ocProvider, setOcProvider] = useState("");
  const [ocMethod, setOcMethod] = useState("");
  const [paste, setPaste] = useState("");
  const [gemKey, setGemKey] = useState("");
  const logRef = useRef<HTMLPreElement>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (modal.phase !== "running") return;
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [modal.phase]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [modal.lines]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4">
      <div className="w-full max-w-[560px] rounded-[13px] border border-line2 bg-panel px-5 py-4 shadow-xl">
        <div className="flex items-center gap-2">
          <span className="text-amber2">
            <Icon d={ICONS.plug} size={15} />
          </span>
          <h2 className="text-[14px] font-semibold">Connect {p.name}</h2>
          <span className="text-[11.5px] text-faint">real sign-in via the official CLI</span>
          <button className={`${btnCls} ml-auto`} onClick={onClose}>
            Close
          </button>
        </div>

        {modal.phase === "choice" && p.id === "opencode" && (
          <div className="mt-3">
            <p className="text-[12px] leading-relaxed text-muted">
              OpenCode stores one credential per provider. Pick the provider to sign in to —
              CodeVeen runs <span className="font-mono">opencode auth login</span> for it and
              streams the flow here.
            </p>
            <div className="mt-2 flex flex-wrap gap-1">
              {OPENCODE_COMMON.map((c) => (
                <button
                  key={c}
                  className={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] ${ocProvider === c ? "border-amber/50 bg-amber/10 text-amber2" : "border-line bg-panel2 text-muted"}`}
                  onClick={() => setOcProvider(c)}
                >
                  {c}
                </button>
              ))}
            </div>
            <div className="mt-2 flex flex-col gap-1.5">
              <input className={inputCls} placeholder="Provider id — e.g. anthropic" value={ocProvider} onChange={(e) => setOcProvider(e.target.value)} />
              <input className={inputCls} placeholder="Login method label (optional — e.g. API key)" value={ocMethod} onChange={(e) => setOcMethod(e.target.value)} />
            </div>
            <div className="mt-3 flex gap-1.5">
              <button className={primaryCls} disabled={!ocProvider.trim()} onClick={() => onStart(ocProvider.trim(), ocMethod.trim() || null)}>
                Start sign-in
              </button>
              <button className={btnCls} onClick={() => onStart(null, null)}>
                Open terminal picker instead
              </button>
            </div>
          </div>
        )}

        {modal.phase === "choice" && p.id === "gemini" && (
          <div className="mt-3">
            <div className="rounded-[8px] border border-amber/35 bg-amber/8 px-3 py-2 text-[11.5px] leading-relaxed text-amber2">
              Consumer Google sign-in for Gemini CLI ended on June 18, 2026. Google now recommends
              signing in via <b>Antigravity</b>, or connecting Gemini CLI with a <b>Gemini API key</b>
              (stored in your OS keyring, never written to a file).
            </div>
            {onSwitchToAntigravity && (
              <div className="mt-3 flex gap-1.5">
                <button className={primaryCls} onClick={onSwitchToAntigravity}>
                  Switch to Antigravity
                </button>
              </div>
            )}
            <div className="my-3 border-t border-line" />
            <div className="flex items-center gap-1.5">
              <input
                type="password"
                className={inputCls}
                placeholder="Gemini API key (AIza…)"
                value={gemKey}
                onChange={(e) => setGemKey(e.target.value)}
              />
              <button className={btnCls} disabled={!gemKey.trim()} onClick={() => onGeminiKey(gemKey.trim())}>
                Save key & connect
              </button>
            </div>
          </div>
        )}

        {modal.phase === "signin" && (
          <div className="mt-3">
            <p className="text-[12px] leading-relaxed text-muted">
              {p.id === "antigravity"
                ? "Antigravity is open. In the app, click Sign in — Google's sign-in page opens in your browser. Finish signing in there, then come back here and continue. CodeVeen never reads Antigravity's sign-in files."
                : p.id === "gemini"
                  ? "A terminal is open running Gemini. Sign in with your Google account there, then come back here and continue."
                  : `Sign in inside ${p.name} itself, then come back here and continue.`}
            </p>
            <div className="mt-3 flex gap-1.5">
              <button className={primaryCls} onClick={onSigninDone}>
                I finished signing in — continue
              </button>
              {p.id === "antigravity" && (
                <button className={btnCls} onClick={onOpenProvider}>
                  Open Antigravity again
                </button>
              )}
              <button className={btnCls} onClick={onClose}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {modal.phase === "confirm" && (
          <div className="mt-3">
            <p className="text-[12px] leading-relaxed text-muted">
              {p.id === "antigravity"
                ? "Only confirm if you finished signing in with your Google account in Antigravity. CodeVeen cannot check Antigravity's sign-in itself — your confirmation is the only record."
                : `Only confirm if you finished signing in inside ${p.name}. CodeVeen cannot check this provider's sign-in itself — your confirmation is the only record.`}
            </p>
            <div className="mt-3 flex gap-1.5">
              <button className={primaryCls} onClick={onConfirm}>
                I signed in — record it
              </button>
              <button className={btnCls} onClick={onClose}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {modal.phase !== "choice" && modal.phase !== "signin" && modal.phase !== "confirm" && (
          <div className="mt-3">
            {modal.phase === "running" && (
              <div className="flex items-center gap-2 text-[12px] text-muted">
                <span className="inline-block h-[8px] w-[8px] animate-pulse rounded-full bg-amber" />
                Waiting for sign-in to complete — CodeVeen checks the session every few seconds
                ({Math.max(0, Math.floor((Date.now() - modal.startedAt) / 1000))}s elapsed, gives up after 5 min).
              </div>
            )}
            {modal.phase === "done-ok" && (
              <div className="rounded-[7px] border border-green/30 bg-green/5 px-3 py-2 text-[12.5px] text-green">
                ✓ {modal.detail || "Authenticated"} — {p.name} is connected.
                {modal.verify === null && (
                  <div className="mt-1 text-[11.5px] text-muted">Running a verification test ping…</div>
                )}
                {modal.verify && modal.verify.ok && (
                  <div className="mt-1 text-[11.5px]">
                    Verification ping ok · {modal.verify.latency_ms}ms
                    {modal.verify.preview ? ` · “${modal.verify.preview.slice(0, 60)}”` : ""}
                  </div>
                )}
                {modal.verify && !modal.verify.ok && (
                  <div className="mt-1 text-[11.5px] text-red">
                    Signed in, but the verification ping failed: {modal.verify.detail}
                  </div>
                )}
              </div>
            )}
            {modal.phase === "done-fail" && (
              <div className="rounded-[7px] border border-red/30 bg-red/5 px-3 py-2 text-[12.5px] text-red">
                ✗ {modal.detail || "Sign-in did not complete."}
              </div>
            )}

            {modal.url && (
              <div className="mt-3 rounded-[9px] border border-amber/40 bg-amber/5 px-3 py-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-amber2">
                  {modal.code ? "Open this verification link" : "Open this sign-in link"}
                </div>
                <div className="mt-1 select-all break-all font-mono text-[11.5px] text-ink">{modal.url}</div>
                <div className="mt-2 flex gap-1.5">
                  <button className={primaryCls} onClick={() => api.openExternal(modal.url!)}>
                    Open in browser
                  </button>
                  <CopyButton text={modal.url} label="Copy link" />
                </div>
                {modal.openedUrl && (
                  <div className="mt-1.5 text-[10.5px] text-faint">
                    CodeVeen already opened this page in your browser — use Copy link if it did not appear.
                  </div>
                )}
              </div>
            )}
            {modal.code && (
              <div className="mt-2 rounded-[9px] border border-line2 bg-panel2 px-3 py-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                  Device code — enter it on the verification page
                </div>
                <div className="mt-1 flex items-center gap-3">
                  <span className="select-all font-mono text-[26px] font-bold tracking-[0.2em] text-ink">{modal.code}</span>
                  <CopyButton text={modal.code} label="Copy code" />
                </div>
                <div className="mt-1 text-[10.5px] text-faint">
                  Codes expire after a few minutes — if this one stops working, cancel and start sign-in again for a fresh code.
                </div>
              </div>
            )}

            <pre
              ref={logRef}
              className="mt-3 h-[160px] overflow-auto whitespace-pre-wrap rounded-[8px] bg-panel2 px-3 py-2 font-mono text-[10.5px] leading-relaxed text-muted"
            >
              {modal.lines.length ? modal.lines.join("\n") : "Starting the provider's sign-in…"}
            </pre>

            {modal.phase === "running" && modal.acceptsInput && (
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  className={inputCls}
                  placeholder="Paste the code from the browser here, if the CLI asks for one"
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && paste.trim()) {
                      onInput(paste.trim());
                      setPaste("");
                    }
                  }}
                />
                <button
                  className={btnCls}
                  disabled={!paste.trim()}
                  onClick={() => {
                    onInput(paste.trim());
                    setPaste("");
                  }}
                >
                  Send
                </button>
              </div>
            )}

            <div className="mt-3 flex flex-wrap gap-1.5">
              {modal.phase === "running" && (
                <button className={`${btnCls} text-red`} onClick={onCancel}>
                  Cancel sign-in
                </button>
              )}
              {modal.phase === "running" && p.id === "antigravity" && (
                <button className={btnCls} onClick={onOpenProvider}>
                  Open Antigravity IDE
                </button>
              )}
              {modal.phase === "done-fail" && (
                <button className={primaryCls} onClick={() => onStart(null, null)}>
                  Try again
                </button>
              )}
              {modal.phase === "done-ok" && (
                <button className={primaryCls} onClick={onClose}>
                  Done
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------- MCP tab ----------------

function McpTab({
  servers,
  onChanged,
  onError,
}: {
  servers: McpServerInfo[];
  onChanged: () => void;
  onError: (e: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [tools, setTools] = useState<McpTool[]>([]);
  const [toolList, setToolList] = useState<McpToolList | null>(null);
  const [toolsBusy, setToolsBusy] = useState(false);
  const [callTool, setCallTool] = useState("");
  const [callArgs, setCallArgs] = useState("{}");
  const [callResult, setCallResult] = useState<string | null>(null);
  const [callBusy, setCallBusy] = useState(false);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [inPrompt, setInPrompt] = useState(true);

  useEffect(() => {
    let dead = false;
    void api.mcpGetContextEnabled().then((v) => { if (!dead) setInPrompt(v); }).catch(() => {});
    return () => { dead = true; };
  }, []);

  const listTools = useCallback(
    async (id: string) => {
      setSelected(id);
      setToolsBusy(true);
      setCallResult(null);
      try {
        const r = await api.mcpListTools(id);
        setTools(r.tools);
        setToolList(r);
        if (r.tools.length > 0) setCallTool(r.tools[0].name);
        // First listing pins the set on the Rust side; refresh the card badge.
        if (!r.pinned_hash || r.changed) onChanged();
      } catch (e) {
        setTools([]);
        setToolList(null);
        onError(String(e));
      } finally {
        setToolsBusy(false);
      }
    },
    [onChanged, onError],
  );

  const splitArgs = (text: string) =>
    text.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((a) => a.replace(/^"|"$/g, "")) ?? [];

  return (
    <div className="mx-auto grid max-w-[980px] grid-cols-[320px_1fr] gap-4">
      <div>
        <div className="mb-2 text-[12px] font-semibold text-muted">MCP servers (stdio)</div>
        <div className="flex flex-col gap-2">
          {servers.map((s) => (
            <div key={s.id} className={`craft-card rounded-[9px] px-3 py-2.5 ${selected === s.id ? "border-amber/40" : ""}`}>
              <div className="flex items-center gap-2">
                <span className="text-[12.5px] font-semibold">{s.name}</span>
                {s.builtin && <span className="rounded-full border border-line2 bg-panel3 px-1.5 py-0.5 text-[9px] text-muted">built-in</span>}
                {s.tools_hash ? (
                  <span
                    className="rounded-full border border-green/30 bg-green/10 px-1.5 py-0.5 text-[9px] text-green"
                    title={`Tool set reviewed and pinned at ${s.tools_hash.slice(0, 16)}…`}
                  >
                    reviewed
                  </span>
                ) : (
                  <span
                    className="rounded-full border border-line2 bg-panel3 px-1.5 py-0.5 text-[9px] text-faint"
                    title="Tools have not been reviewed, so this server is kept out of prompts"
                  >
                    unreviewed
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate font-mono text-[10.5px] text-faint" title={`${s.command} ${s.args.join(" ")}`}>
                {s.command} {s.args.join(" ")}
              </div>
              <div className="mt-2 flex gap-1.5">
                <button className={btnCls} disabled={toolsBusy} onClick={() => listTools(s.id)}>
                  {toolsBusy && selected === s.id ? "Listing…" : "List tools"}
                </button>
                <button
                  className={`${btnCls} text-red`}
                  onClick={async () => {
                    try {
                      await api.mcpRemoveServer(s.id);
                      if (selected === s.id) { setSelected(null); setTools([]); }
                      onChanged();
                    } catch (e) {
                      onError(String(e));
                    }
                  }}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
          {servers.length === 0 && (
            <p className="text-[12px] text-faint">No MCP servers yet — add one below.</p>
          )}
        </div>

        {/* Prompt assembly runs in Rust, so this flag lives in providers.json,
            not localStorage. Off = no MCP text reaches any prompt at all. */}
        <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-[9px] border border-line bg-panel2 px-3 py-2.5">
          <input
            type="checkbox"
            className="mt-0.5 accent-[var(--color-amber)]"
            checked={inPrompt}
            onChange={async (e) => {
              const on = e.target.checked;
              setInPrompt(on);
              try {
                await api.mcpSetContextEnabled(on);
              } catch (err) {
                setInPrompt(!on);
                onError(String(err));
              }
            }}
          />
          <span className="text-[11.5px] leading-relaxed text-muted">
            Tell agents about reviewed MCP servers
            <span className="block text-[11px] text-faint">
              Only servers whose tools you have listed are named, and always as{" "}
              <span className="font-mono">server.tool</span>. Tool descriptions are never injected.
            </span>
          </span>
        </label>

        <div className="mt-4 rounded-[11px] border border-line bg-panel px-3.5 py-3">
          <div className="text-[12.5px] font-semibold">Add MCP server</div>
          <div className="mt-2 flex flex-col gap-1.5">
            <input className={inputCls} placeholder="Name — e.g. GitHub" value={name} onChange={(e) => setName(e.target.value)} />
            <input className={inputCls} placeholder="Command — e.g. npx" value={command} onChange={(e) => setCommand(e.target.value)} />
            <input className={inputCls} placeholder="Args — e.g. -y @modelcontextprotocol/server-github" value={args} onChange={(e) => setArgs(e.target.value)} />
            <button
              className={primaryCls}
              onClick={async () => {
                try {
                  await api.mcpAddServer(name, command, splitArgs(args));
                  setName(""); setCommand(""); setArgs("");
                  onChanged();
                } catch (e) {
                  onError(String(e));
                }
              }}
            >
              Add server
            </button>
          </div>
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-baseline gap-2">
          <span className="text-[12px] font-semibold text-muted">
            {selected ? `Tools — ${servers.find((s) => s.id === selected)?.name || selected}` : "Tools"}
          </span>
          {toolList?.pinned_hash && (
            <span className="font-mono text-[10px] text-faint" title="sha256 of name + description + inputSchema">
              pin {toolList.pinned_hash.slice(0, 10)}
            </span>
          )}
        </div>

        {/* A tool description that changed after review is the rug pull. Show it,
            do not absorb it: re-pinning is a separate, deliberate click. */}
        {toolList?.changed && selected && (
          <div className="mb-2 rounded-[9px] border border-red/40 bg-red/10 px-3 py-2">
            <div className="text-[12px] font-semibold text-red">This server's tool set changed</div>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted">
              Pinned at <span className="font-mono">{toolList.pinned_hash?.slice(0, 10)}</span>, now serving{" "}
              <span className="font-mono">{toolList.current_hash.slice(0, 10)}</span>. Read the descriptions
              below, then re-approve if you trust the change — until then this server stays out of prompts.
            </p>
            <button
              className={`${btnCls} mt-1.5`}
              onClick={async () => {
                try {
                  await api.mcpApproveTools(selected);
                  const next = await api.mcpListTools(selected);
                  setToolList(next);
                  setTools(next.tools);
                  onChanged();
                } catch (e) {
                  onError(String(e));
                }
              }}
            >
              Re-approve tool set
            </button>
          </div>
        )}

        {!selected && (
          <p className="text-[12.5px] text-faint">
            Pick a server and choose “List tools”. CodeVeen starts the server over stdio,
            runs the MCP handshake (initialize → tools/list) and shows what it offers.
          </p>
        )}
        {selected && tools.length === 0 && !toolsBusy && (
          <p className="text-[12.5px] text-faint">No tools returned yet.</p>
        )}
        <div className="flex flex-col gap-2">
          {tools.map((t) => (
            <div key={t.name} className="rounded-[9px] border border-line bg-panel px-3.5 py-2.5">
              <div className="font-mono text-[12.5px] font-semibold text-amber2">{t.name}</div>
              <div className="mt-0.5 text-[12px] leading-relaxed text-muted">{t.description}</div>
              {t.input_schema && (
                <details className="mt-1.5">
                  <summary className="cursor-pointer text-[11px] text-faint">input schema</summary>
                  <pre className="mt-1 overflow-x-auto rounded-[7px] bg-panel2 px-2.5 py-2 font-mono text-[10.5px] text-muted">{t.input_schema}</pre>
                </details>
              )}
            </div>
          ))}
        </div>

        {selected && tools.length > 0 && (
          <div className="mt-4 rounded-[11px] border border-line bg-panel px-3.5 py-3">
            <div className="text-[12.5px] font-semibold">Call a tool</div>
            <div className="mt-2 flex flex-col gap-1.5">
              <select className={inputCls} value={callTool} onChange={(e) => setCallTool(e.target.value)}>
                {tools.map((t) => (
                  <option key={t.name} value={t.name}>{t.name}</option>
                ))}
              </select>
              <textarea
                className={`${inputCls} font-mono`}
                rows={3}
                value={callArgs}
                onChange={(e) => setCallArgs(e.target.value)}
                placeholder='Arguments as JSON — e.g. {"path": "/home/you/project"}'
              />
              <button
                className={primaryCls}
                disabled={callBusy}
                onClick={async () => {
                  setCallBusy(true);
                  try {
                    const r = await api.mcpCallTool(selected, callTool, callArgs);
                    setCallResult(r.text);
                  } catch (e) {
                    setCallResult(String(e));
                  } finally {
                    setCallBusy(false);
                  }
                }}
              >
                {callBusy ? "Calling…" : "Call tool"}
              </button>
              {callResult !== null && (
                <pre className="max-h-[260px] overflow-auto whitespace-pre-wrap rounded-[7px] bg-panel2 px-3 py-2 font-mono text-[11px] leading-relaxed text-ink">{callResult}</pre>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------- Skills tab ----------------

function SkillsTab({
  skills,
  onChanged,
  onError,
}: {
  skills: SkillInfo[];
  onChanged: () => void;
  onError: (e: string) => void;
}) {
  const [installPath, setInstallPath] = useState("");
  const [overrideFor, setOverrideFor] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const enabled = skills.filter((s) => s.enabled);

  const toggle = async (s: SkillInfo, override: boolean) => {
    try {
      await api.setSkillEnabled(s.id, !s.enabled, override);
      setOverrideFor(null);
      onChanged();
    } catch (e) {
      onError(String(e));
    }
  };

  return (
    <div className="mx-auto max-w-[980px]">
      <div className="rounded-[11px] border border-amber/25 bg-amber/5 px-4 py-3 text-[12px] leading-relaxed text-muted">
        <span className="font-semibold text-amber2">Skills auditor:</span> every skill pack is
        static-scanned before it can be enabled — dangerous shell patterns, credential access,
        network exfiltration, obfuscation, persistence and sudo are flagged with file:line
        findings. <span className="text-red">HIGH risk skills are quarantined</span> and need an
        explicit override. The auditor only reads files; it never runs skill code.
      </div>

      {enabled.length > 0 && (
        <div className="mt-3 rounded-[11px] border border-green/25 bg-green/5 px-4 py-2.5 text-[12px] text-muted">
          <span className="font-semibold text-green">Available capabilities:</span>{" "}
          {enabled.map((s) => `${s.name}${s.description ? ` — ${s.description}` : ""}`).join(" · ")}
        </div>
      )}

      <div className="mt-4 flex gap-1.5">
        <input
          className={inputCls}
          placeholder="Install from local folder — /path/to/skill (must contain SKILL.md)"
          value={installPath}
          onChange={(e) => setInstallPath(e.target.value)}
        />
        <button
          className={primaryCls}
          onClick={async () => {
            try {
              await api.installSkill(installPath);
              setInstallPath("");
              onChanged();
            } catch (e) {
              onError(String(e));
            }
          }}
        >
          Install + audit
        </button>
      </div>

      <div className="mt-4 flex flex-col gap-3">
        {skills.map((s) => (
          <div key={s.id} className="craft-card rounded-[11px] px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold">{s.name}</span>
              <RiskBadge risk={s.risk} quarantined={s.quarantined} />
              <span className="text-[11px] text-faint">
                {s.source} · {s.file_count} file(s) · {s.findings.length} finding(s)
              </span>
              <div className="ml-auto flex gap-1.5">
                <button className={btnCls} onClick={() => setExpanded(expanded === s.id ? null : s.id)}>
                  {expanded === s.id ? "Hide findings" : "Findings"}
                </button>
                {s.enabled ? (
                  <button className={btnCls} onClick={() => toggle(s, false)}>Disable</button>
                ) : s.quarantined ? (
                  <button className={`${btnCls} border-red/40 text-red`} onClick={() => setOverrideFor(s.id)}>
                    Enable (quarantined)…
                  </button>
                ) : (
                  <button className={primaryCls} onClick={() => toggle(s, false)}>Enable</button>
                )}
                {s.source === "config" && (
                  <button
                    className={`${btnCls} text-red`}
                    onClick={async () => {
                      try {
                        await api.removeSkill(s.id);
                        onChanged();
                      } catch (e) {
                        onError(String(e));
                      }
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
            {s.description && <div className="mt-1 text-[12.5px] text-muted">{s.description}</div>}
            <div className="mt-0.5 truncate font-mono text-[10.5px] text-faint">{s.path}</div>

            {overrideFor === s.id && (
              <div className="mt-2.5 rounded-[8px] border border-red/40 bg-red/5 px-3 py-2.5 text-[12px] leading-relaxed text-red">
                This skill is HIGH risk and quarantined. Enabling it lets agents follow its
                instructions and run its scripts. Only continue if you wrote it or fully trust
                its source.
                <div className="mt-2 flex gap-1.5">
                  <button className={`${btnCls} border-red/50 text-red`} onClick={() => toggle(s, true)}>
                    I reviewed the findings — enable anyway
                  </button>
                  <button className={btnCls} onClick={() => setOverrideFor(null)}>Cancel</button>
                </div>
              </div>
            )}

            {expanded === s.id && (
              <div className="mt-2.5 flex flex-col gap-1">
                {s.findings.length === 0 && (
                  <div className="rounded-[7px] border border-green/30 bg-green/5 px-2.5 py-1.5 text-[11.5px] text-green">
                    ✓ No findings — the auditor found nothing dangerous in this pack.
                  </div>
                )}
                {s.findings.map((f, i) => (
                  <div key={i} className="flex items-start gap-2 rounded-[7px] bg-panel2 px-2.5 py-1.5 text-[11.5px]">
                    <span className={`mt-0.5 flex-none rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${f.severity === "high" ? "bg-red/15 text-red" : f.severity === "medium" ? "bg-amber/15 text-amber2" : "bg-blue/15 text-blue"}`}>
                      {f.severity}
                    </span>
                    <span className="min-w-0">
                      <span className="font-semibold">{f.rule}</span>{" "}
                      <span className="font-mono text-faint">{f.file}:{f.line}</span>
                      <span className="block truncate font-mono text-[10.5px] text-muted" title={f.snippet}>{f.snippet}</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {skills.length === 0 && (
          <p className="text-[12.5px] text-faint">
            No skills installed. Install a skill pack folder above, or drop one into
            ~/.config/codeveen/skills or your project's .codeveen/skills.
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------- Run tab ----------------

function RunTab({
  defaultProviderId,
  providers,
  health,
  healthBusy,
  runs,
  onRun,
  onHealth,
}: {
  defaultProviderId: string | null;
  providers: ProviderInfo[];
  health: Record<string, ProviderHealth>;
  healthBusy: string | null;
  runs: RunCard[];
  onRun: (providerId: string, prompt: string, model: string | null) => void;
  onHealth: (id: string) => void;
}) {
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("Say hello and tell me one thing you can do in this project.");
  const selected =
    providers.find((p) => p.id === providerId) ||
    providers.find((p) => p.id === defaultProviderId) ||
    providers.find((p) => p.connected);
  const models = useMemo(() => {
    if (!selected) return [];
    const h = health[selected.id];
    return h?.models.length ? h.models : selected.models;
  }, [selected, health]);

  return (
    <div className="mx-auto max-w-[980px]">
      <div className="rounded-[11px] border border-line bg-panel px-4 py-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-[220px] flex-1 flex-col gap-1 text-[11px] font-semibold text-muted">
            Provider
            <select
              className={inputCls}
              value={selected?.id || ""}
              onChange={(e) => { setProviderId(e.target.value); setModel(""); }}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={p.status === "not-found"}>
                  {p.name} — {p.status}
                </option>
              ))}
            </select>
          </label>
          {selected?.kind === "model-endpoint" && (
            <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-[11px] font-semibold text-muted">
              Model
              {models.length > 0 ? (
                <span className="flex flex-col gap-1.5">
                  <select className={inputCls} value={model || models[0]} onChange={(e) => setModel(e.target.value)}>
                    {models.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                  <span className="flex flex-wrap gap-1">
                    {models.slice(0, 12).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setModel(m)}
                        title={`Use ${m}`}
                        className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${(model || models[0]) === m ? "border-amber/60 bg-amber/15 text-amber2" : "border-line bg-panel2 text-muted hover:border-line2 hover:text-ink"}`}
                      >
                        {m}
                      </button>
                    ))}
                    {models.length > 12 && <span className="px-1 py-0.5 text-[10.5px] text-faint">+{models.length - 12} more in dropdown</span>}
                  </span>
                </span>
              ) : (
                <span className="flex gap-1.5">
                  <input className={inputCls} placeholder="model name" value={model} onChange={(e) => setModel(e.target.value)} />
                  <button className={btnCls} disabled={healthBusy === selected.id} onClick={() => onHealth(selected.id)}>
                    {healthBusy === selected.id ? "Checking…" : "List models"}
                  </button>
                </span>
              )}
            </label>
          )}
        </div>
        <textarea
          className={`${inputCls} mt-2.5`}
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Prompt — runs in your project folder, output streams below"
        />
        <div className="mt-2 flex items-center gap-2">
          <button
            className={primaryCls}
            disabled={!selected || !prompt.trim()}
            onClick={() => selected && onRun(selected.id, prompt.trim(), model || (models[0] ?? null))}
          >
            Run
          </button>
          <span className="text-[11.5px] text-faint">
            Runs are independent — start several providers in parallel and compare. In Threads,
            the composer provider applies per message.
          </span>
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-3">
        {runs.map((r) => (
          <RunCardView key={r.id} run={r} />
        ))}
        {runs.length === 0 && (
          <p className="text-[12.5px] text-faint">No runs yet this session.</p>
        )}
      </div>
    </div>
  );
}

function RunCardView({ run }: { run: RunCard }) {
  const outRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [run.lines.length]);
  return (
    <div className="rounded-[11px] border border-line bg-panel px-4 py-3">
      <div className="flex items-center gap-2">
        <span className={`h-[8px] w-[8px] rounded-full ${run.state === "running" ? "animate-pulse bg-amber" : run.state === "done" ? "bg-green" : "bg-red"}`} />
        <span className="text-[12.5px] font-semibold">{run.providerName}</span>
        <span className="truncate text-[11.5px] text-faint">{run.prompt}</span>
        <span className="ml-auto flex-none text-[11px] text-faint">
          {run.state === "running" ? "streaming…" : run.detail}
        </span>
        {run.state === "running" && (
          <button className={`${btnCls} flex-none`} onClick={() => api.providerRunCancel(run.id)}>
            Cancel
          </button>
        )}
      </div>
      <pre
        ref={outRef}
        className="mt-2 max-h-[320px] min-h-[60px] overflow-auto whitespace-pre-wrap rounded-[8px] bg-panel2 px-3 py-2 font-mono text-[11.5px] leading-relaxed"
      >
        {run.lines.length === 0
          ? "waiting for output…"
          : run.lines.map((l, i) => (
              <span key={i} className={l.stream === "stderr" ? "text-faint" : "text-ink"}>
                {l.line}
                {"\n"}
              </span>
            ))}
      </pre>
    </div>
  );
}
