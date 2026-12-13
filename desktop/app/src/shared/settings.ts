// App settings — VS Code's settings model, shrunk to what CodeVeen
// has: one typed object persisted in localStorage, every surface
// (Settings overlay, editor, drawing) reads the same live copy via
// useSettings. Auto Save mirrors VS Code's files.autoSave=afterDelay:
// when on, dirty files save themselves `autoSaveDelay` ms after you
// stop typing. Ctrl+S always works, on or off.
import { useEffect, useState } from "react";

export type AppSettings = {
  autoSave: boolean;
  autoSaveDelay: number; // ms after typing stops
  editorFontSize: number;
  wordWrap: boolean;
  tabSize: number; // spaces per indent level (2, 4 or 8)
  showLineNumbers: boolean;
  minimap: boolean;
  editorFontFamily: string; // key into FONT_FAMILIES
  trimTrailingOnSave: boolean;
  searchMaxResults: number;
  restoreLastView: boolean;
};

export const FONT_FAMILIES: Record<string, { label: string; css: string }> = {
  jetbrains: { label: "JetBrains Mono", css: '"JetBrains Mono", ui-monospace, "SF Mono", monospace' },
  ui: { label: "System mono", css: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' },
  dejavu: { label: "DejaVu Sans Mono", css: '"DejaVu Sans Mono", ui-monospace, monospace' },
};

export const DEFAULT_SETTINGS: AppSettings = {
  autoSave: false,
  autoSaveDelay: 800,
  editorFontSize: 13,
  wordWrap: false,
  tabSize: 2,
  showLineNumbers: true,
  minimap: false,
  editorFontFamily: "jetbrains",
  trimTrailingOnSave: false,
  searchMaxResults: 500,
  restoreLastView: true,
};

const KEY = "codeveen-settings";
const EVENT = "codeveen-settings-changed";

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      autoSave: parsed.autoSave ?? DEFAULT_SETTINGS.autoSave,
      autoSaveDelay:
        typeof parsed.autoSaveDelay === "number" && parsed.autoSaveDelay >= 200
          ? parsed.autoSaveDelay
          : DEFAULT_SETTINGS.autoSaveDelay,
      editorFontSize:
        typeof parsed.editorFontSize === "number" &&
        parsed.editorFontSize >= 10 &&
        parsed.editorFontSize <= 24
          ? parsed.editorFontSize
          : DEFAULT_SETTINGS.editorFontSize,
      wordWrap: parsed.wordWrap ?? DEFAULT_SETTINGS.wordWrap,
      tabSize: [2, 4, 8].includes(parsed.tabSize ?? 0) ? (parsed.tabSize as number) : DEFAULT_SETTINGS.tabSize,
      showLineNumbers: parsed.showLineNumbers ?? DEFAULT_SETTINGS.showLineNumbers,
      minimap: parsed.minimap ?? DEFAULT_SETTINGS.minimap,
      editorFontFamily:
        parsed.editorFontFamily && parsed.editorFontFamily in FONT_FAMILIES
          ? parsed.editorFontFamily
          : DEFAULT_SETTINGS.editorFontFamily,
      trimTrailingOnSave: parsed.trimTrailingOnSave ?? DEFAULT_SETTINGS.trimTrailingOnSave,
      searchMaxResults:
        typeof parsed.searchMaxResults === "number" && parsed.searchMaxResults >= 50 && parsed.searchMaxResults <= 5000
          ? parsed.searchMaxResults
          : DEFAULT_SETTINGS.searchMaxResults,
      restoreLastView: parsed.restoreLastView ?? DEFAULT_SETTINGS.restoreLastView,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const next = { ...loadSettings(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // storage full/blocked — settings still apply for this session
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: next }));
  return next;
}

/** Live settings: re-renders when Settings (or another surface) changes them. */
export function useSettings(): AppSettings {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  useEffect(() => {
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<AppSettings>).detail;
      setSettings(detail ?? loadSettings());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === KEY) setSettings(loadSettings());
    };
    window.addEventListener(EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return settings;
}

/** Ask the app shell to open the Settings overlay (Ctrl+, does the same). */
export function openSettings() {
  window.dispatchEvent(new CustomEvent("codeveen-open-settings"));
}
