// CodeVeen Pro Licensing via Dodo Payments Public License API.
//
// Design rules (plan-2026-12-11/03-marketplace-and-money.md):
// 1. Local core is NEVER gated. Opening files, editing, running agents,
//    graph, whiteboard, and proof gates stay free forever.
// 2. Dodo Payments' /licenses/activate, /licenses/validate, and
//    /licenses/deactivate endpoints are public — no merchant API secret
//    is ever shipped inside the desktop binary.
// 3. Offline-first grace: once activated, a valid license stays active
//    for up to 14 days without internet connectivity. Revalidation runs
//    quietly in the background and degrades cleanly if revoked/expired.
import { useEffect, useState } from "react";
import {
  evaluateLicense,
  hasEngine,
  hasFeature,
  inferPlanFromProduct,
  maskLicenseKey,
  type DodoEnv,
  type LicenseRecord,
  type LicenseState,
  type PlanTier,
  type ProFeature,
} from "../shared/licenseCore";

export {
  evaluateLicense,
  hasEngine,
  hasFeature,
  inferPlanFromProduct,
  maskLicenseKey,
  type DodoEnv,
  type LicenseRecord,
  type LicenseState,
  type PlanTier,
  type ProFeature,
};

const STORAGE_KEY = "codeveen-license-v1";
const EVENT_NAME = "codeveen-license-changed";
const REVALIDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const DODO_HOSTS: Record<DodoEnv, string> = {
  live: "https://live.dodopayments.com",
  test: "https://test.dodopayments.com",
};

export const CHECKOUT_URL = "https://codeveen.tech/#pricing";

export function loadLicenseRecord(): LicenseRecord | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LicenseRecord>;
    if (!parsed.licenseKey || !parsed.instanceId) return null;
    return {
      licenseKey: parsed.licenseKey,
      instanceId: parsed.instanceId,
      licenseKeyId: parsed.licenseKeyId ?? "",
      plan: parsed.plan === "team" ? "team" : "pro",
      productId: parsed.productId ?? "",
      productName: parsed.productName ?? "CodeVeen Pro",
      customerEmail: parsed.customerEmail ?? "",
      customerName: parsed.customerName ?? "",
      env: parsed.env === "test" ? "test" : "live",
      activatedAt: parsed.activatedAt ?? new Date().toISOString(),
      validatedAt: parsed.validatedAt ?? parsed.activatedAt ?? new Date().toISOString(),
      status: parsed.status ?? "active",
    };
  } catch {
    return null;
  }
}

function saveLicenseRecord(record: LicenseRecord | null) {
  try {
    if (record) localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore storage quota errors
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: record }));
  }
}

function defaultDeviceName(): string {
  if (typeof navigator === "undefined") return "CodeVeen Desktop";
  const plat = navigator.platform || "Desktop";
  return `CodeVeen (${plat})`;
}

type DodoActivateResponse = {
  id: string;
  license_key_id: string;
  name: string;
  created_at: string;
  product?: { product_id?: string; name?: string | null };
  customer?: { email?: string; name?: string };
};

/**
 * Activate a Dodo Payments license key against /licenses/activate.
 * Tries the chosen environment (live by default), and returns a clear
 * human-readable error if the key is invalid, inactive, or at its
 * activation limit.
 */
export async function activateLicense(
  rawKey: string,
  opts: { env?: DodoEnv; deviceName?: string } = {},
): Promise<{ ok: true; record: LicenseRecord } | { ok: false; error: string }> {
  const key = rawKey.trim();
  if (key.length < 6) {
    return { ok: false, error: "Please paste the full license key from your Dodo Payments email." };
  }
  const env: DodoEnv = opts.env ?? "live";
  const deviceName = (opts.deviceName || defaultDeviceName()).slice(0, 64);

  try {
    const res = await fetch(`${DODO_HOSTS[env]}/licenses/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: key, name: deviceName }),
    });

    if (res.status === 404) {
      return {
        ok: false,
        error:
          env === "live"
            ? "License key not found. If this is a sandbox key, switch to Test mode and retry."
            : "License key not found in Dodo Test mode.",
      };
    }
    if (res.status === 403) {
      return { ok: false, error: "This license key is inactive, expired, or revoked." };
    }
    if (res.status === 422) {
      return {
        ok: false,
        error: "Activation limit reached for this key. Deactivate an older device first.",
      };
    }
    if (!res.ok) {
      return { ok: false, error: `Activation failed (HTTP ${res.status}). Please try again.` };
    }

    const data = (await res.json()) as DodoActivateResponse;
    const now = new Date().toISOString();
    const productName = data.product?.name || "CodeVeen Pro";
    const record: LicenseRecord = {
      licenseKey: key,
      instanceId: data.id,
      licenseKeyId: data.license_key_id || "",
      plan: inferPlanFromProduct(productName, key),
      productId: data.product?.product_id || "",
      productName,
      customerEmail: data.customer?.email || "",
      customerName: data.customer?.name || "",
      env,
      activatedAt: data.created_at || now,
      validatedAt: now,
      status: "active",
    };
    saveLicenseRecord(record);
    return { ok: true, record };
  } catch {
    return {
      ok: false,
      error: "Could not reach Dodo Payments to activate this key. Check your internet connection.",
    };
  }
}

/** Revalidate an existing license key instance against Dodo Payments. */
export async function validateStoredLicense(): Promise<LicenseState> {
  const current = loadLicenseRecord();
  if (!current) return evaluateLicense(null);

  try {
    const res = await fetch(`${DODO_HOSTS[current.env]}/licenses/validate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        license_key: current.licenseKey,
        license_key_instance_id: current.instanceId,
      }),
    });
    if (!res.ok) {
      // Network or 5xx: keep offline grace window intact.
      const graceRec: LicenseRecord = { ...current, status: "grace" };
      saveLicenseRecord(graceRec);
      return evaluateLicense(graceRec);
    }
    const data = (await res.json()) as { valid?: boolean };
    if (data.valid) {
      const fresh: LicenseRecord = {
        ...current,
        status: "active",
        validatedAt: new Date().toISOString(),
      };
      saveLicenseRecord(fresh);
      return evaluateLicense(fresh);
    }
    const invalidRec: LicenseRecord = { ...current, status: "invalid" };
    saveLicenseRecord(invalidRec);
    return evaluateLicense(invalidRec);
  } catch {
    const graceRec: LicenseRecord = { ...current, status: "grace" };
    saveLicenseRecord(graceRec);
    return evaluateLicense(graceRec);
  }
}

/** Deactivate this machine's activation slot on Dodo Payments and clear local state. */
export async function deactivateStoredLicense(): Promise<{ ok: boolean; warning?: string }> {
  const current = loadLicenseRecord();
  if (!current) return { ok: true };

  let warning: string | undefined;
  try {
    const res = await fetch(`${DODO_HOSTS[current.env]}/licenses/deactivate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        license_key: current.licenseKey,
        license_key_instance_id: current.instanceId,
      }),
    });
    if (!res.ok && res.status !== 404) {
      warning = `Removed locally, but remote deactivation returned HTTP ${res.status}.`;
    }
  } catch {
    warning = "Removed locally while offline — remote activation slot was not freed.";
  }

  saveLicenseRecord(null);
  return { ok: true, warning };
}

/** Open Settings directly on the Pro & Billing tab. */
export function openBillingSettings() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("codeveen-open-settings"));
  setTimeout(() => window.dispatchEvent(new CustomEvent("codeveen-settings-billing")), 40);
}

/** Live React hook for CodeVeen license state, with silent daily revalidation. */
export function useLicense(): LicenseState {
  const [state, setState] = useState<LicenseState>(() => evaluateLicense(loadLicenseRecord()));

  useEffect(() => {
    const refresh = () => setState(evaluateLicense(loadLicenseRecord()));
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) refresh();
    };
    window.addEventListener(EVENT_NAME, refresh);
    window.addEventListener("storage", onStorage);

    // Quiet background validation if last check was > 24h ago
    const rec = loadLicenseRecord();
    if (rec && rec.status !== "invalid") {
      const age = Date.now() - Date.parse(rec.validatedAt || rec.activatedAt);
      if (Number.isFinite(age) && age > REVALIDATE_INTERVAL_MS) {
        void validateStoredLicense();
      }
    }

    return () => {
      window.removeEventListener(EVENT_NAME, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return state;
}
