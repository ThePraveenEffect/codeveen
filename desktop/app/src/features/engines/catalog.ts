// Paid Engines — real runtime unlocks (Grok Dec 11: not prompt packs).
// Infra: ~$0 per user (runs on their machine + BYOK). Our Oracle/AWS = thin relay only.

export type EngineId = "night_shift" | "second_opinion" | "proof_engine";

export type EngineDef = {
  id: EngineId;
  name: string;
  tagline: string;
  feature: "cloud_runner" | "overnight" | "skill_host";
  mcpTools: string[];
  freeFallback: string;
};

export const ENGINES: EngineDef[] = [
  {
    id: "night_shift",
    name: "Night Shift",
    tagline:
      "Headless daemon on your box: UTC cron fires enabled schedules each minute, morning digest, Undo per run (snapshots outside workspace). Webhook inbox with thin relay (not day-1).",
    feature: "cloud_runner",
    mcpTools: ["codeveen_engine_schedule", "codeveen_engine_digest"],
    freeFallback: "Desktop runs only while open; approvals stay pending; no morning digest.",
  },
  {
    id: "second_opinion",
    name: "Second Opinion",
    tagline:
      "One different model reviews each diff; serious findings land in Needs-you. Minimal day-1: paste git diff → second model via your key.",
    feature: "overnight",
    mcpTools: ["codeveen_engine_review — not implemented yet"],
    freeFallback: "Manual Verify / review buttons stay free on desktop.",
  },
  {
    id: "proof_engine",
    name: "Proof Engine",
    tagline:
      "Preview — measured bare vs skills/MCP A/B (≥3× each). Not implemented as an MCP tool yet.",
    feature: "skill_host",
    mcpTools: ["codeveen_engine_skills_list", "codeveen_engine_proof — not implemented yet"],
    freeFallback: "Built-in free MCP + manual skill on/off; no A/B proof runs yet.",
  },
];

export function engineById(id: string): EngineDef | undefined {
  return ENGINES.find((e) => e.id === id);
}
