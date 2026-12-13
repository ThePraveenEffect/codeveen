import { useEffect, useState } from "react";
import { ENGINES } from "./catalog";
import { hasEngine, useLicense, openBillingSettings } from "../../services/license";
import * as api from "../../services/tauri";
import { toast } from "../../shared/toast";

type DaemonStatus = {
  running: boolean;
  cwd: string;
  ticks: number;
  last_tick_at: string;
  last_digest_path: string | null;
  note: string;
  schedules: { id: string; cron_hint: string; enabled: boolean; prompt: string }[];
};

export function EnginesView() {
  const license = useLicense();
  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const nightShiftUnlocked = hasEngine(license, "cloud_runner");

  const refresh = async () => {
    if (!api.isTauri) return;
    try {
      const s = (await api.cloudDaemonStatus(null)) as DaemonStatus;
      setStatus(s);
    } catch (e) {
      toast.error(String(e));
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const writeDigest = async () => {
    if (!nightShiftUnlocked) {
      toast.info("Morning digest is a Cloud Night Shift feature.");
      openBillingSettings();
      return;
    }
    setBusy(true);
    try {
      const path = await api.cloudWriteDigest(null);
      toast.info(`Morning digest → ${path.split("/").pop()}`);
      await refresh();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const enableMorningSchedule = async () => {
    if (!nightShiftUnlocked) {
      toast.info("Schedules unlock with Cloud Night Shift ($15).");
      openBillingSettings();
      return;
    }
    setBusy(true);
    try {
      await api.cloudUpsertSchedule({
        id: "morning-digest",
        cronHint: "0 9 * * *",
        prompt: "Write overnight digest and surface Needs-you items.",
        provider: "local",
        enabled: true,
      });
      toast.info(
        "Schedule saved. Start the daemon with: codeveen-desktop --cloud-daemon — ticks alone do not fire jobs yet.",
      );
      await refresh();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="engines-view">
      <header className="flex items-center gap-3 border-b border-line px-5 py-3">
        <div>
          <h1 className="text-[15px] font-semibold text-ink">Paid Engines & MCP Skills</h1>
          <p className="text-[11.5px] text-muted">
            Honest status: Night Shift runs enabled cron jobs (UTC) + digest; Second Opinion / Proof are preview. Keep the daemon running.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="ml-auto rounded-[7px] border border-line px-2.5 py-1 text-[11px] text-muted hover:text-ink"
        >
          Refresh
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-auto p-5">
        <div className="mb-4 rounded-[12px] border border-amber/30 bg-amber/8 px-4 py-3 text-[12.5px] leading-relaxed text-ink">
          <b className="text-amber2">Preview honesty.</b> Night Shift fires enabled <strong>UTC cron</strong> schedules only
          while{" "}
          <code className="font-mono text-[11px]">codeveen-desktop --cloud-daemon --cwd .</code> is running. Second Opinion
          / Proof are previews until shipped.
        </div>

        <div className="grid gap-3 lg:grid-cols-3">
          {ENGINES.map((eng) => {
            const unlocked = hasEngine(license, eng.feature);
            const preview = eng.id !== "night_shift";
            return (
              <div
                key={eng.id}
                className={`rounded-[12px] border p-4 ${
                  unlocked && !preview ? "border-green/35 bg-green/5" : "border-line bg-panel"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-semibold text-ink">{eng.name}</span>
                  <span
                    className={`ml-auto rounded-[5px] border px-1.5 py-px font-mono text-[9.5px] uppercase ${
                      preview
                        ? "border-line2 bg-panel3 text-faint"
                        : unlocked
                          ? "border-green/40 bg-green/10 text-green"
                          : "border-amber/40 bg-amber/10 text-amber2"
                    }`}
                  >
                    {preview ? "preview" : unlocked ? "unlocked" : "cloud"}
                  </span>
                </div>
                <p className="mt-1.5 text-[12px] text-muted">{eng.tagline}</p>
                <div className="mt-2 font-mono text-[10px] text-faint">
                  MCP: {eng.mcpTools.join(", ")}
                </div>
                <p className="mt-2 text-[11px] text-faint">Free fallback: {eng.freeFallback}</p>
                {!unlocked && !preview && (
                  <button
                    type="button"
                    onClick={() => openBillingSettings()}
                    className="mt-3 rounded-[7px] bg-amber px-2.5 py-1 text-[11px] font-semibold text-amber-ink"
                  >
                    Unlock with Cloud ($15)
                  </button>
                )}
                {preview && (
                  <p className="mt-3 text-[11px] text-faint">Not day-1 Cloud unlock — ships after Night Shift cron is solid.</p>
                )}
              </div>
            );
          })}
        </div>

        <section className="mt-6 rounded-[12px] border border-line bg-panel p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[13px] font-semibold text-ink">Cloud daemon status</h2>
            <span
              className={`rounded-[5px] border px-1.5 py-px font-mono text-[9.5px] uppercase ${
                status?.running ? "border-green/40 text-green" : "border-line2 text-faint"
              }`}
            >
              {status?.running ? "running" : "not running"}
            </span>
            <button
              type="button"
              disabled={busy || !api.isTauri}
              onClick={() => void enableMorningSchedule()}
              className="ml-auto rounded-[7px] border border-line px-2.5 py-1 text-[11px] font-medium text-muted hover:border-violet/40 hover:text-violet disabled:opacity-40"
            >
              Save 09:00 schedule
            </button>
            <button
              type="button"
              disabled={busy || !api.isTauri}
              onClick={() => void writeDigest()}
              className="rounded-[7px] border border-line px-2.5 py-1 text-[11px] font-medium text-muted hover:border-violet/40 hover:text-violet disabled:opacity-40"
            >
              {busy ? "Writing…" : "Write digest now"}
            </button>
          </div>
          {status ? (
            <div className="mt-3 space-y-1 font-mono text-[11px] text-muted">
              <div>cwd: {status.cwd}</div>
              <div>ticks: {status.ticks} · last: {status.last_tick_at || "—"}</div>
              <div>digest: {status.last_digest_path || "none yet"}</div>
              <div className="text-faint">{status.note}</div>
              <div className="pt-2 text-ink">schedules: {status.schedules.length}</div>
              {status.schedules.map((j) => (
                <div key={j.id} className="pl-2 text-faint">
                  · {j.id} [{j.enabled ? "on" : "off"}] {j.cron_hint}
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-[12px] text-faint">Open in Desktop to read daemon state.</p>
          )}
        </section>
      </div>
    </div>
  );
}

export default EnginesView;
