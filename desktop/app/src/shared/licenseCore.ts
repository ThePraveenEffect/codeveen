// Pure CodeVeen Pro licensing types and offline-grace evaluator.
// Zero React/Tauri dependencies so Node unit tests import it directly.

export type PlanTier = "free" | "pro" | "team";
export type DodoEnv = "live" | "test";

export type ProFeature =
  | "pro_packs"
  | "run_compare"
  | "cost_export"
  | "cloud_sync"
  | "unlimited_workspaces"
  /** Paid Engines (Cloud) — real runtime unlocks, not prompt packs. */
  | "cloud_runner"
  | "overnight"
  | "skill_host";

export type LicenseRecord = {
  licenseKey: string;
  instanceId: string;
  licenseKeyId: string;
  plan: PlanTier;
  productId: string;
  productName: string;
  customerEmail: string;
  customerName: string;
  env: DodoEnv;
  activatedAt: string;
  validatedAt: string;
  status: "active" | "grace" | "invalid";
};

export type LicenseState = {
  record: LicenseRecord | null;
  tier: PlanTier;
  isPro: boolean;
  isTeam: boolean;
  inGrace: boolean;
  graceDaysLeft: number;
};

export const GRACE_DAYS = 14;

/** Derive plan tier from Dodo product name or key prefix. */
export function inferPlanFromProduct(productName?: string | null, licenseKey?: string): PlanTier {
  const hay = `${productName ?? ""} ${licenseKey ?? ""}`.toLowerCase();
  if (hay.includes("team") || hay.includes("cloud") || hay.includes("enterprise") || hay.startsWith("cvteam")) {
    return "team";
  }
  if (
    hay.includes("pro") ||
    hay.includes("founder") ||
    hay.includes("pack") ||
    hay.includes("codeveen") ||
    (licenseKey && licenseKey.trim().length >= 8)
  ) {
    return "pro";
  }
  return "free";
}

/** Pure entitlement evaluator — determines active tier + offline grace window. */
export function evaluateLicense(record: LicenseRecord | null, nowMs = Date.now()): LicenseState {
  if (!record || record.status === "invalid") {
    return { record, tier: "free", isPro: false, isTeam: false, inGrace: false, graceDaysLeft: 0 };
  }
  const validatedMs = Date.parse(record.validatedAt || record.activatedAt);
  const ageDays = Number.isFinite(validatedMs) ? Math.max(0, (nowMs - validatedMs) / 86_400_000) : 0;
  const expiredGrace = ageDays > GRACE_DAYS;
  if (expiredGrace) {
    return {
      record: { ...record, status: "invalid" },
      tier: "free",
      isPro: false,
      isTeam: false,
      inGrace: false,
      graceDaysLeft: 0,
    };
  }
  const inGrace = record.status === "grace" || ageDays > 3;
  const graceDaysLeft = Math.max(0, Math.ceil(GRACE_DAYS - ageDays));
  const tier = record.plan === "team" ? "team" : "pro";
  return {
    record,
    tier,
    isPro: true,
    isTeam: tier === "team",
    inGrace,
    graceDaysLeft,
  };
}

/** Cloud (team) unlocks all engines; Pro/founder currently unlocks engines too
 *  while we consolidate SKUs onto Cloud. Free never gets paid engines. */
export function hasFeature(state: LicenseState, feature: ProFeature): boolean {
  if (!state.isPro) return false;
  if (feature === "cloud_runner" || feature === "overnight" || feature === "skill_host") {
    return state.isPro; // Cloud / Away founder keys during transition
  }
  return state.isPro;
}

export function hasEngine(state: LicenseState, engine: "cloud_runner" | "overnight" | "skill_host"): boolean {
  return hasFeature(state, engine);
}

export function maskLicenseKey(key: string): string {
  const k = key.trim();
  if (k.length <= 10) return k;
  return `${k.slice(0, 6)}••••${k.slice(-4)}`;
}
