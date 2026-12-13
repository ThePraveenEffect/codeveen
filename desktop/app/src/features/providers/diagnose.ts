// "Why can't I use this provider?" — one ordered answer.
//
// The checks already existed but were scattered: binary presence in the
// provider status, sign-in in the auth probe, reachability and model
// rejection in the API check. A user had to run three buttons and read
// three panels to learn one fact. Provider wiring (binary missing, not
// signed in, wrong URL, wrong model id) is the single largest category of
// real-world coding-agent defects — 24.5% of 600 sampled issues — so it
// gets one surface and one verdict.
//
// Kept free of React and Tauri imports so it can be unit tested directly.
import type { ApiCheckResult, ProviderAuth, ProviderInfo } from "../../shared/types";

export type DiagLevel = "bad" | "warn" | "ok";
export type DiagFinding = { level: DiagLevel; title: string; fix?: string };

export const INSTALL_HINT: Record<string, string> = {
  "claude-code": "Install: npm install -g @anthropic-ai/claude-code",
  codex: "Install: npm install -g @openai/codex",
  opencode: "Install: npm install -g opencode-ai",
  gemini: "Install: npm install -g @google/gemini-cli",
  antigravity: "Install Antigravity from antigravity.google — the agy CLI signs in with your Google account",
  aider: "Install: pip install aider-chat",
};

export function isLocalEndpoint(url: string): boolean {
  return /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1/.test(url);
}

/** Only the findings that need action. Healthy providers render nothing. */
export function actionableFindings(findings: DiagFinding[]): DiagFinding[] {
  return findings.filter((f) => f.level !== "ok");
}

/**
 * A saved provider can outlive its install. A native `<select>` whose value
 * is not among its options keeps the stale value but *renders the first
 * option*: the composer showed the wrong label while the message still went to a
 * provider that no longer exists. This returns the selection that should be
 * stored, so the visible option and the wire value cannot disagree.
 *
 * "local" is always legal — it is a bridge mode, not an installed tool.
 */
export function coerceProviderSelection(
  saved: string,
  selectableIds: Iterable<string>,
  fallback = "claude-code",
): { id: string; changed: boolean } {
  if (saved === "local" || saved === "muse-bridge") {
    return { id: fallback, changed: true };
  }
  for (const id of selectableIds) {
    if (id === saved) return { id: saved, changed: false };
  }
  return { id: fallback, changed: true };
}

export function diagnoseProvider(
  p: ProviderInfo,
  a: ProviderAuth | undefined,
  chk: ApiCheckResult | undefined,
): DiagFinding[] {
  const out: DiagFinding[] = [];

  if (p.status === "not-found" || a?.state === "not-installed") {
    out.push({
      level: "bad",
      title: "The command is not on this PC, so nothing can run",
      fix: INSTALL_HINT[p.id] || "Install it, then press Refresh.",
    });
    return out; // every other check would be noise until this is true
  }

  if (p.kind === "cli") {
    if (a?.state === "not-authenticated") {
      out.push({
        level: "bad",
        title: "Installed, but not signed in",
        fix: "Sign in — the CLI keeps its own credentials, CodeVeen never stores them.",
      });
    } else if (a?.state === "unreachable") {
      out.push({
        level: "bad",
        title: "Cannot reach the provider's sign-in service",
        fix: a.detail || "Check the network or VPN, then press Refresh.",
      });
    } else if (a?.state === "authenticated") {
      out.push({ level: "ok", title: a.account ? `Signed in as ${a.account}` : "Signed in" });
    } else if (!a) {
      out.push({ level: "warn", title: "Sign-in not checked yet", fix: "Press Diagnose." });
    }
  }

  if (p.kind === "model-endpoint") {
    if (!p.detail.trim()) {
      out.push({
        level: "bad",
        title: "No base URL saved",
        fix: "Add the API root, e.g. https://api.example.com/v1.",
      });
    } else if (!p.has_key && !isLocalEndpoint(p.detail)) {
      out.push({
        level: "warn",
        title: "No API key saved",
        fix: "Remote servers normally need one — save it, then Diagnose.",
      });
    }
    if (chk) {
      if (chk.ok) {
        out.push({ level: "ok", title: `Answered in ${chk.latency_ms}ms` });
      } else {
        const byStatus: Record<string, { title: string; fix?: string }> = {
          "auth-failed": {
            title: "The server rejected the API key (401/403)",
            fix: "Replace the key, or check it is allowed to use this model.",
          },
          "rate-limited": { title: "Rate limited (429)", fix: "Wait a moment, then Diagnose again." },
          "not-found": {
            title: "Base URL or model not found (404)",
            fix: "Check the URL ends at the API root, and that the model id exists on this server.",
          },
          unreachable: { title: "The server could not be reached", fix: chk.detail },
          timeout: { title: "The server timed out", fix: "Slow or blocked by a firewall." },
          "not-connected": { title: "Not connected in CodeVeen", fix: "Connect it first." },
          error: {
            title:
              chk.http_status === 400
                ? "The server rejected the request (400) — usually the model id or the API shape"
                : chk.detail || "The request failed",
            fix:
              chk.http_status === 400
                ? "Pick a model this endpoint actually serves, and confirm OpenAI vs Anthropic shape."
                : undefined,
          },
        };
        const m = byStatus[chk.status] ?? { title: chk.detail || `Failed (${chk.status})` };
        out.push({ level: "bad", ...m });
      }
    }
  }

  if (p.kind === "cli" && !chk && a?.state === "authenticated") {
    out.push({ level: "warn", title: "Not pinged yet", fix: "Diagnose sends one tiny real prompt." });
  }

  return out;
}
