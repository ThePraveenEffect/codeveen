// Providers service hook — registry state persisted by the Rust core
// (~/.config/codeveen/providers.json). Keeps CLI providers, HTTP model
// endpoints, custom tools, and live auth states in sync across Composer,
// RightPanel, Settings, and ProvidersView.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Provider, ProviderAuth, ProviderInfo } from "../shared/types";
import * as api from "./tauri";

export const FALLBACK_PROVIDERS: Provider[] = [
  { id: "claude-code", name: "Claude Code", installed: false, path: "", version: "", enabled: false, headless: true },
  { id: "codex", name: "Codex", installed: false, path: "", version: "", enabled: false, headless: true },
  { id: "opencode", name: "OpenCode", installed: false, path: "", version: "", enabled: false, headless: true },
  { id: "antigravity", name: "Antigravity", installed: false, path: "", version: "", enabled: false, headless: true },
  { id: "gemini", name: "Gemini CLI", installed: false, path: "", version: "", enabled: false, headless: true },
  { id: "aider", name: "Aider", installed: false, path: "", version: "", enabled: false, headless: true },
];

export function notifyProvidersChanged() {
  window.dispatchEvent(new CustomEvent("codeveen-providers-changed"));
}

/**
 * Defaults for the ProviderInfo fields that older code paths don't set.
 * When these four were added, every hand-built literal in the app broke the
 * build; spreading this keeps the next added field a one-line change.
 */
export const blankProviderInfo = (): Pick<ProviderInfo, "key_hint" | "endpoint_kind" | "header_names" | "auth_method"> => ({
  key_hint: "",
  endpoint_kind: "",
  header_names: [],
  auth_method: "",
});


export function useProviders() {
  const [providers, setProviders] = useState<Provider[]>(FALLBACK_PROVIDERS);
  const [allProviders, setAllProviders] = useState<ProviderInfo[]>([]);
  const [authMap, setAuthMap] = useState<Record<string, ProviderAuth>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [ps, all] = await Promise.all([
        api.isTauri ? api.listProviders() : Promise.resolve(FALLBACK_PROVIDERS),
        api.providersList().catch(() => [] as ProviderInfo[]),
      ]);
      setProviders(ps);
      setAllProviders(all);
      setError(null);
      if (api.isTauri) {
        api
          .providerAuthStatusAll()
          .then((list) => {
            const m: Record<string, ProviderAuth> = {};
            list.forEach((a) => {
              m[a.id] = a;
            });
            setAuthMap(m);
          })
          .catch(() => {});
      }
    } catch (e) {
      setError(`Provider scan failed: ${String(e)}`);
    }
  }, []);

  const toggle = useCallback(async (id: string) => {
    const current = providers.find((p) => p.id === id);
    if (!current || !current.installed) return;
    try {
      setProviders(await api.setProviderEnabled(id, !current.enabled));
      setAllProviders(await api.providersList().catch(() => []));
      setError(null);
      notifyProvidersChanged();
    } catch (e) {
      setError(`Could not update provider: ${String(e)}`);
    }
  }, [providers]);

  useEffect(() => {
    refresh();
    window.addEventListener("codeveen-providers-changed", refresh);
    return () => window.removeEventListener("codeveen-providers-changed", refresh);
  }, [refresh]);

  const enabled = useMemo(
    () => providers.filter((p) => p.enabled && p.installed),
    [providers],
  );

  // Real CLIs / API endpoints only. Legacy muse-bridge is not selectable.
  const selectable = useMemo(() => {
    const enabledIds = new Set(enabled.map((p) => p.id));
    if (allProviders.length > 0) {
      return allProviders.filter((p) => {
        if (p.kind === "bridge" || p.id === "muse-bridge" || p.id === "local") return false;
        // Connected means the user granted this provider inside CodeVeen.
        // Enabled/detected alone must never make a provider selectable.
        return p.connected && enabledIds.has(p.id) || (p.connected && !p.builtin);
      });
    }
    return enabled
      .filter((p) => p.id !== "muse-bridge" && p.id !== "local")
      .map((p) => ({
        ...blankProviderInfo(),
        id: p.id,
        name: p.name,
        kind: "cli" as const,
        detail: p.path,
        version: p.version,
        status: "detected" as const,
        connected: false,
        models: [],
        builtin: true,
        has_key: false,
      }));
  }, [allProviders, enabled]);

  return { providers, allProviders, authMap, enabled, selectable, error, refresh, toggle };
}
