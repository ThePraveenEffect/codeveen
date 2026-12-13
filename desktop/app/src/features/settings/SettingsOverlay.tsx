import { useEffect, useRef, useState } from "react";
import * as api from "../../services/tauri";
import {
  CHECKOUT_URL,
  activateLicense,
  deactivateStoredLicense,
  maskLicenseKey,
  useLicense,
  validateStoredLicense,
  type DodoEnv,
} from "../../services/license";
import { ICONS, Icon } from "../../shared/icons";
import { FONT_FAMILIES, updateSettings, useSettings } from "../../shared/settings";
import { SHORTCUTS } from "../../shared/shortcuts";
import { toast } from "../../shared/toast";
import type { BridgeStatus, Provider } from "../../shared/types";

type SettingsSection = "editor" | "providers" | "workbench" | "shortcuts" | "billing" | "bridge";

export function ProviderList({
  providers,
  onToggle,
  onTest,
  compact,
}: {
  providers: Provider[];
  onToggle: (id: string) => void;
  onTest?: (id: string) => void;
  compact?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      {providers.map((pr) => (
        <div key={pr.id} className="flex items-center gap-2.5 rounded-[9px] border border-line bg-panel2/80 px-3 py-2">
          <span
            className={`grid h-[28px] w-[28px] flex-none place-items-center rounded-[7px] border ${
              pr.enabled ? "border-amber/40 bg-amber/10 text-amber2" : "border-line2 bg-panel3 text-muted"
            }`}
          >
            <Icon d={ICONS.plug} size={14} />
          </span>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-ink">{pr.name}</div>
            <div className="truncate text-[11px] text-muted">
              {pr.installed ? pr.version || pr.path : "Not installed on this PC"}
            </div>
          </div>
          <div className="ml-auto flex flex-none gap-1.5">
            {onTest && pr.enabled && (
              <button
                type="button"
                onClick={() => onTest(pr.id)}
                className="rounded-[7px] border border-line2 bg-panel3 px-2 py-1 text-[11px] font-semibold text-ink hover:bg-panel2"
              >
                Test
              </button>
            )}
            <button
              type="button"
              onClick={() => onToggle(pr.id)}
              disabled={!pr.installed}
              className={`rounded-[7px] px-2.5 py-1 text-[11px] font-semibold ${
                pr.enabled ? "border border-green/35 bg-green/10 text-green" : "bg-amber text-amber-ink"
              } disabled:opacity-35`}
            >
              {pr.enabled ? "Connected" : "Connect"}
            </button>
          </div>
        </div>
      ))}
      {!compact && (
        <p className="mt-1 text-[11px] leading-relaxed text-faint">
          Providers run through their official CLIs headlessly and save to ~/.config/codeveen/providers.json.
          Test sends a quick “reply OK” verification message.
        </p>
      )}
    </div>
  );
}

const NAV_ITEMS: { id: SettingsSection; label: string; icon: string }[] = [
  { id: "editor", label: "Editor", icon: ICONS.editor },
  { id: "providers", label: "Providers", icon: ICONS.plug },
  { id: "workbench", label: "Workbench & Search", icon: ICONS.settings },
  { id: "shortcuts", label: "Shortcuts", icon: ICONS.keyboard },
  { id: "billing", label: "Pro & Billing", icon: ICONS.crown },
  { id: "bridge", label: "Bridge & About", icon: ICONS.runs },
];

export function SettingsOverlay({
  open,
  close,
  providers,
  onToggle,
  onTestProvider,
  status,
  onToggleWatcher,
  onRefreshProviders,
}: {
  open: boolean;
  close: () => void;
  providers: Provider[];
  onToggle: (id: string) => void;
  onTestProvider: (id: string) => void;
  status: BridgeStatus | null;
  onToggleWatcher: () => void;
  onRefreshProviders: () => void;
}) {
  const settings = useSettings();
  const license = useLicense();
  const [section, setSection] = useState<SettingsSection>("editor");
  const [shortcutFilter, setShortcutFilter] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [deviceInput, setDeviceInput] = useState("");
  const [dodoEnv, setDodoEnv] = useState<DodoEnv>("live");
  const [licenseBusy, setLicenseBusy] = useState(false);
  const [licenseErr, setLicenseErr] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open) return;
    const returnTo = document.activeElement as HTMLElement | null;
    const focusPanel = setTimeout(() => panelRef.current?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const nodes = panelRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const activeEl = document.activeElement;
      if (!e.shiftKey && activeEl === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && (activeEl === first || activeEl === panelRef.current)) {
        e.preventDefault();
        last.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(focusPanel);
      document.removeEventListener("keydown", onKey, true);
      returnTo?.focus?.();
    };
  }, [open]);

  // Palette "Keyboard Shortcuts" or Upgrade CTAs open Settings on the target tab.
  useEffect(() => {
    if (!open) return;
    const onShortcuts = () => setSection("shortcuts");
    const onBilling = () => setSection("billing");
    window.addEventListener("codeveen-settings-shortcuts", onShortcuts);
    window.addEventListener("codeveen-settings-billing", onBilling);
    return () => {
      window.removeEventListener("codeveen-settings-shortcuts", onShortcuts);
      window.removeEventListener("codeveen-settings-billing", onBilling);
    };
  }, [open]);

  if (!open) return null;
  const watching = status?.watching ?? false;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={close}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        className="hardware-panel flex h-[min(640px,84vh)] w-[min(760px,94vw)] flex-col overflow-hidden rounded-xl outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="flex h-[46px] flex-none items-center gap-2.5 border-b border-line px-4">
          <span className="text-amber2">
            <Icon d={ICONS.settings} size={15} />
          </span>
          <h2 id="settings-title" className="text-[13.5px] font-semibold">Settings</h2>
          <span className="text-[11px] text-faint">v{__APP_VERSION__}</span>
          <button
            type="button"
            onClick={close}
            aria-label="Close settings"
            className="ml-auto flex items-center gap-1 rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-ink"
          >
            <span>Esc</span>
            <Icon d={ICONS.x} size={11} />
          </button>
        </div>

        {/* 2-column body */}
        <div className="flex min-h-0 flex-1">
          <nav aria-label="Settings sections" className="flex w-[184px] flex-none flex-col gap-0.5 border-r border-line bg-panel/60 p-2">
            {NAV_ITEMS.map((item) => {
              const active = section === item.id;
              return (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => setSection(item.id)}
                  className={`flex items-center gap-2 rounded-[7px] px-2.5 py-2 text-left text-[12px] font-medium transition-colors ${
                    active
                      ? "bg-amber/12 text-amber2"
                      : "text-muted hover:bg-panel2 hover:text-ink"
                  }`}
                >
                  <Icon d={item.icon} size={14} />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div data-scroll data-testid="settings-scroll" className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {section === "editor" && (
              <div className="flex flex-col gap-2.5">
                <SectionHeading title="Editor & Saving" />
                <SettingRow
                  title="Auto Save"
                  desc="Save code files and drawings automatically after you pause typing. Ctrl+S always works."
                >
                  <Toggle
                    on={settings.autoSave}
                    onClick={() => updateSettings({ autoSave: !settings.autoSave })}
                    label={settings.autoSave ? "On" : "Off"}
                  />
                </SettingRow>
                <SettingRow title="Auto Save delay" desc="Wait time after typing stops before saving.">
                  <div className="flex gap-1">
                    {[800, 1500, 3000, 5000].map((ms) => (
                      <button
                        type="button"
                        key={ms}
                        disabled={!settings.autoSave}
                        onClick={() => updateSettings({ autoSaveDelay: ms })}
                        className={`rounded-[6px] border px-2 py-1 font-mono text-[11px] disabled:opacity-35 ${
                          settings.autoSaveDelay === ms
                            ? "border-amber/50 bg-amber/10 text-amber2"
                            : "border-line2 bg-panel3 text-muted hover:text-ink"
                        }`}
                      >
                        {ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`}
                      </button>
                    ))}
                  </div>
                </SettingRow>
                <SettingRow title="Font size" desc="Ctrl+= / Ctrl+- / Ctrl+0 also zoom the editor.">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => updateSettings({ editorFontSize: Math.max(10, settings.editorFontSize - 1) })}
                      className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px] border border-line2 bg-panel3 text-muted hover:text-ink"
                    >
                      −
                    </button>
                    <span className="w-[42px] text-center font-mono text-[12px]">{settings.editorFontSize}px</span>
                    <button
                      type="button"
                      onClick={() => updateSettings({ editorFontSize: Math.min(24, settings.editorFontSize + 1) })}
                      className="flex h-[26px] w-[26px] items-center justify-center rounded-[6px] border border-line2 bg-panel3 text-muted hover:text-ink"
                    >
                      +
                    </button>
                  </div>
                </SettingRow>
                <SettingRow title="Editor font" desc="Monospace font family for code.">
                  <select
                    value={settings.editorFontFamily}
                    onChange={(e) => updateSettings({ editorFontFamily: e.target.value })}
                    className="rounded-[6px] border border-line2 bg-panel3 px-2 py-1 text-[11.5px] text-ink outline-none"
                  >
                    {Object.entries(FONT_FAMILIES).map(([key, f]) => (
                      <option key={key} value={key}>{f.label}</option>
                    ))}
                  </select>
                </SettingRow>
                <SettingRow title="Tab size" desc="Spaces per indent level when pressing Tab.">
                  <div className="flex gap-1">
                    {[2, 4, 8].map((n) => (
                      <button
                        type="button"
                        key={n}
                        onClick={() => updateSettings({ tabSize: n })}
                        className={`rounded-[6px] border px-2.5 py-1 font-mono text-[11px] ${
                          settings.tabSize === n
                            ? "border-amber/50 bg-amber/10 text-amber2"
                            : "border-line2 bg-panel3 text-muted hover:text-ink"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </SettingRow>
                <SettingRow title="Word wrap" desc="Wrap long lines instead of horizontal scroll (Alt+Z).">
                  <Toggle
                    on={settings.wordWrap}
                    onClick={() => updateSettings({ wordWrap: !settings.wordWrap })}
                    label={settings.wordWrap ? "On" : "Off"}
                  />
                </SettingRow>
                <SettingRow title="Line numbers" desc="Show the line-number gutter in the editor.">
                  <Toggle
                    on={settings.showLineNumbers}
                    onClick={() => updateSettings({ showLineNumbers: !settings.showLineNumbers })}
                    label={settings.showLineNumbers ? "On" : "Off"}
                  />
                </SettingRow>
                <SettingRow title="Minimap" desc="Zoomed-out overview map on the right edge of the editor.">
                  <Toggle
                    on={settings.minimap}
                    onClick={() => updateSettings({ minimap: !settings.minimap })}
                    label={settings.minimap ? "On" : "Off"}
                  />
                </SettingRow>
                <SettingRow title="Trim trailing whitespace on save" desc="Clean trailing spaces whenever a file saves.">
                  <Toggle
                    on={settings.trimTrailingOnSave}
                    onClick={() => updateSettings({ trimTrailingOnSave: !settings.trimTrailingOnSave })}
                    label={settings.trimTrailingOnSave ? "On" : "Off"}
                  />
                </SettingRow>
              </div>
            )}

            {section === "providers" && (
              <div>
                <div className="mb-3 flex items-center justify-between">
                  <SectionHeading title="CLI Providers" />
                  <button
                    type="button"
                    onClick={onRefreshProviders}
                    className="flex items-center gap-1 rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[11px] text-amber2 hover:bg-panel3"
                  >
                    <Icon d={ICONS.refresh} size={11} /> Rescan
                  </button>
                </div>
                <ProviderList providers={providers} onToggle={onToggle} onTest={onTestProvider} />
              </div>
            )}

            {section === "workbench" && (
              <div className="flex flex-col gap-2.5">
                <SectionHeading title="Workbench & Search" />
                <SettingRow
                  title="Reopen last view"
                  desc="On launch, return to the view, tabs and cursor positions you left."
                >
                  <Toggle
                    on={settings.restoreLastView}
                    onClick={() => updateSettings({ restoreLastView: !settings.restoreLastView })}
                    label={settings.restoreLastView ? "On" : "Off"}
                  />
                </SettingRow>
                <SettingRow
                  title="Maximum search results"
                  desc="How many matches Ctrl+Shift+F collects before stopping."
                >
                  <div className="flex gap-1">
                    {[200, 500, 1000, 2000].map((n) => (
                      <button
                        type="button"
                        key={n}
                        onClick={() => updateSettings({ searchMaxResults: n })}
                        className={`rounded-[6px] border px-2 py-1 font-mono text-[11px] ${
                          settings.searchMaxResults === n
                            ? "border-amber/50 bg-amber/10 text-amber2"
                            : "border-line2 bg-panel3 text-muted hover:text-ink"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </SettingRow>
              </div>
            )}

            {section === "shortcuts" && (
              <div>
                <SectionHeading title="Keyboard Shortcuts" />
                <input
                  value={shortcutFilter}
                  onChange={(e) => setShortcutFilter(e.target.value)}
                  placeholder="Filter shortcuts…"
                  className="mb-3 w-full rounded-[7px] border border-line bg-panel2 px-2.5 py-1.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                />
                {(["Global", "Editor", "Explorer", "Search", "Palette"] as const).map((group) => {
                  const rows = SHORTCUTS.filter(
                    (s) =>
                      s.group === group &&
                      (!shortcutFilter ||
                        `${s.label} ${s.keys}`.toLowerCase().includes(shortcutFilter.toLowerCase())),
                  );
                  if (rows.length === 0) return null;
                  return (
                    <div key={group} className="mb-3">
                      <div className="mb-1 text-[10px] font-bold tracking-[0.14em] text-faint">
                        {group.toUpperCase()}
                      </div>
                      {rows.map((s) => (
                        <div key={s.id} className="flex items-center gap-3 rounded-[6px] px-2 py-1.5 hover:bg-panel2">
                          <span className="min-w-0 flex-1 text-[12px] text-muted">{s.label}</span>
                          <span className="flex flex-none gap-1">
                            {s.keys.split(" / ").map((k) => (
                              <span key={k} className="keycap">{k}</span>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}

            {section === "billing" && (
              <div className="flex flex-col gap-3.5">
                <SectionHeading title="Away & Cloud · Dodo Payments" />
                <div className={`rounded-[10px] border p-3.5 ${license.isPro ? "border-green/35 bg-green/5" : "border-amber/30 bg-amber/5"}`}>
                  <div className="flex items-center gap-2">
                    <span className={license.isPro ? "text-green" : "text-amber2"}>
                      <Icon d={ICONS.crown} size={15} />
                    </span>
                    <span className="text-[13px] font-semibold text-ink">
                      {license.isTeam ? "CodeVeen Cloud" : license.isPro ? "CodeVeen Away" : "Local Core (free forever)"}
                    </span>
                    <span className={`ml-auto rounded-[5px] border px-1.5 py-px font-mono text-[10px] uppercase ${
                      license.isPro
                        ? "border-green/35 bg-green/10 text-green"
                        : "border-line bg-panel2 text-muted"
                    }`}>
                      {license.isPro ? (license.inGrace ? `offline grace (${license.graceDaysLeft}d)` : "active") : "free"}
                    </span>
                  </div>
                  {license.record && license.isPro ? (
                    <div className="mt-2.5 flex flex-col gap-1.5 text-[11.5px] text-muted">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>Key: <code className="font-mono text-ink">{maskLicenseKey(license.record.licenseKey)}</code></span>
                        {license.record.customerEmail && <span>· {license.record.customerEmail}</span>}
                        <span className="text-faint">· {license.record.env === "test" ? "Dodo Test" : "Dodo Live"}</span>
                      </div>
                      <div className="text-[11px] text-faint">
                        Instance <code className="font-mono">{license.record.instanceId}</code> · Verified{" "}
                        {new Date(license.record.validatedAt).toLocaleDateString()}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          disabled={licenseBusy}
                          onClick={async () => {
                            setLicenseBusy(true);
                            const next = await validateStoredLicense();
                            setLicenseBusy(false);
                            if (next.isPro) toast.info("License verified with Dodo Payments.");
                            else toast.error("License is no longer active.");
                          }}
                          className="rounded-[7px] border border-line2 bg-panel2 px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-panel3 disabled:opacity-50"
                        >
                          {licenseBusy ? "Checking…" : "Re-verify key"}
                        </button>
                        <button
                          type="button"
                          disabled={licenseBusy}
                          onClick={async () => {
                            setLicenseBusy(true);
                            const res = await deactivateStoredLicense();
                            setLicenseBusy(false);
                            if (res.warning) toast.info(res.warning);
                            else toast.info("License deactivated from this machine.");
                          }}
                          className="rounded-[7px] border border-red/35 bg-red/10 px-2.5 py-1 text-[11px] font-semibold text-red hover:bg-red/15 disabled:opacity-50"
                        >
                          Deactivate device
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2 flex flex-col gap-2.5">
                      <p className="text-[11.5px] leading-relaxed text-muted">
                        Desktop stays free — including phone approvals (no Away paywall). Hero paid product is{" "}
                        <b className="text-ink">Cloud ($15 founder → $19)</b>: daemon on your own machine, BYOK,
                        cron/webhooks, overnight digest. We sell the control plane, not compute or tokens.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => api.openExternal(CHECKOUT_URL)}
                          className="inline-flex items-center gap-1.5 rounded-[7px] bg-amber px-3 py-1.5 text-[11.5px] font-semibold text-amber-ink hover:opacity-90"
                        >
                          <Icon d={ICONS.external} size={12} />
                          Get Away / Cloud via Dodo
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {!license.isPro && (
                  <div className="rounded-[10px] border border-line bg-panel2/75 p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-[12px] font-semibold text-ink">Activate a Dodo Payments license key</div>
                      <select
                        value={dodoEnv}
                        onChange={(e) => setDodoEnv(e.target.value === "test" ? "test" : "live")}
                        className="rounded-[6px] border border-line2 bg-panel3 px-2 py-0.5 text-[10.5px] text-muted outline-none"
                      >
                        <option value="live">Live mode</option>
                        <option value="test">Test mode</option>
                      </select>
                    </div>
                    <div className="mt-2 flex flex-col gap-2">
                      <input
                        value={keyInput}
                        onChange={(e) => {
                          setKeyInput(e.target.value);
                          setLicenseErr("");
                        }}
                        placeholder="Paste license key (e.g. CVPRO-XXXX-XXXX-XXXX)"
                        className="w-full rounded-[7px] border border-line bg-panel px-2.5 py-1.5 font-mono text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                      />
                      <div className="flex items-center gap-2">
                        <input
                          value={deviceInput}
                          onChange={(e) => setDeviceInput(e.target.value)}
                          placeholder="Device name (optional, e.g. Work Laptop)"
                          className="min-w-0 flex-1 rounded-[7px] border border-line bg-panel px-2.5 py-1.5 text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                        />
                        <button
                          type="button"
                          disabled={licenseBusy || !keyInput.trim()}
                          onClick={async () => {
                            setLicenseBusy(true);
                            setLicenseErr("");
                            const res = await activateLicense(keyInput, {
                              env: dodoEnv,
                              deviceName: deviceInput.trim() || undefined,
                            });
                            setLicenseBusy(false);
                            if (res.ok) {
                              setKeyInput("");
                              setDeviceInput("");
                              toast.info(`Activated ${res.record.productName} on this device.`);
                            } else {
                              setLicenseErr(res.error);
                            }
                          }}
                          className="rounded-[7px] bg-amber px-3 py-1.5 text-[11.5px] font-semibold text-amber-ink hover:opacity-90 disabled:opacity-40"
                        >
                          {licenseBusy ? "Activating…" : "Activate key"}
                        </button>
                      </div>
                      {licenseErr && <div className="text-[11px] text-red">{licenseErr}</div>}
                    </div>
                    <p className="mt-2 text-[10.5px] leading-relaxed text-faint">
                      Verified directly with Dodo Payments&apos; public license API — no merchant secrets stored on disk.
                      Includes a 14-day offline grace window so traveling or working offline never locks your workspace.
                    </p>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-[9px] border border-line bg-panel2/50 p-3">
                    <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">Local Core · $0</div>
                    <ul className="mt-1.5 space-y-1 text-[11.5px] text-muted">
                      <li>· Full desktop engine forever</li>
                      <li>· BYOK Claude / Codex / Ollama</li>
                      <li>· Guard · Undo · Verify · Handoff</li>
                      <li>· Free phone approvals (LAN/Tailscale)</li>
                    </ul>
                  </div>
                  <div className="rounded-[9px] border border-violet/30 bg-violet/5 p-3">
                    <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-violet">Cloud · $15→$19</div>
                    <ul className="mt-1.5 space-y-1 text-[11.5px] text-muted">
                      <li>· Daemon on your PC / Mac mini / VPS</li>
                      <li>· Cron + webhooks · morning digest</li>
                      <li>· Spend cap · kill switch · relay</li>
                      <li>· Control plane — not hosted compute</li>
                    </ul>
                  </div>
                </div>
              </div>
            )}

            {section === "bridge" && (
              <div className="flex flex-col gap-4">
                <div>
                  <SectionHeading title="Local Bridge" />
                  <div className="flex items-center gap-2 rounded-[9px] border border-line bg-panel2/80 px-3 py-2.5 text-[12px] text-muted">
                    <span className={`h-[7px] w-[7px] rounded-full ${watching ? "bg-green" : "bg-red"}`} />
                    <span>{watching ? "Watching local bridge" : "Watcher stopped"}</span>
                    {status && (
                      <span className="text-faint">
                        · {status.queued} queued · {status.working} working · {status.done} done
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={onToggleWatcher}
                      className="ml-auto rounded-[7px] border border-line2 bg-panel3 px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-panel2"
                    >
                      {watching ? "Stop watcher" : "Start watcher"}
                    </button>
                  </div>
                </div>
                <div>
                  <SectionHeading title="About CodeVeen" />
                  <p className="rounded-[9px] border border-line bg-panel2/60 p-3 text-[12px] leading-relaxed text-muted">
                    CodeVeen Desktop {__APP_VERSION__} — local-first agent workbench. Projects, threads, graph,
                    whiteboards, and seeds live on disk as plain files backed by a modular Rust core.
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SectionHeading({ title }: { title: string }) {
  return (
    <h3 className="mb-1.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-amber">
      {title}
    </h3>
  );
}

function SettingRow({ title, desc, children }: { title: string; desc: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-[9px] border border-line bg-panel2/75 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[12px] font-semibold text-ink">{title}</div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-muted">{desc}</div>
      </div>
      <div className="ml-auto flex-none">{children}</div>
    </div>
  );
}

function Toggle({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      role="switch"
      aria-checked={on}
      className={`flex items-center gap-2 rounded-[7px] px-2.5 py-1 text-[11px] font-semibold ${
        on ? "border border-green/35 bg-green/10 text-green" : "border border-line2 bg-panel3 text-muted"
      }`}
    >
      <span className={`relative h-[15px] w-[26px] flex-none rounded-full transition-colors ${on ? "bg-green/70" : "bg-panel"}`}>
        <span
          className="absolute top-[2px] h-[11px] w-[11px] rounded-full bg-white transition-all"
          style={{ left: on ? 13 : 2 }}
        />
      </span>
      {label}
    </button>
  );
}
