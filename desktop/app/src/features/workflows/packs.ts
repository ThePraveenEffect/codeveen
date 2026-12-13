// Curated Workflow Packs — solving the highest-pain 2026 developer jobs.
// Free packs ship unlocked forever; Pro packs unlock with a Dodo Payments
// CodeVeen Pro license key.

export type WorkflowPack = {
  id: string;
  slash: string;
  name: string;
  tagline: string;
  category: "review" | "security" | "shipping" | "architecture" | "debug";
  tier: "free" | "pro";
  recommendedMode: "plan" | "act";
  prompt: string;
};

export const WORKFLOW_PACKS: WorkflowPack[] = [
  {
    id: "pr-walkthrough",
    slash: "/pr-walkthrough",
    name: "AI PR Walkthrough",
    tagline: "Guided file-by-file tour of uncommitted changes so you never rubber-stamp AI code.",
    category: "review",
    tier: "free",
    recommendedMode: "plan",
    prompt:
      "Inspect the current git diff and uncommitted changes. Give me a clear, structured walkthrough before I commit or open a PR:\n1. Executive summary of what changed and why.\n2. File-by-file tour ordered by architectural importance (not alphabetically).\n3. Call out any subtle logic risks, missing error handling, or unexpected side effects.\n4. List what tests or manual verification steps should be run to be confident.",
  },
  {
    id: "security-preflight",
    slash: "/security-preflight",
    name: "Security & Secret Preflight",
    tagline: "Audit auth logic, API routes, shell calls, and secret hygiene before shipping.",
    category: "security",
    tier: "free",
    recommendedMode: "plan",
    prompt:
      "Run a focused security preflight audit on this codebase (prioritizing recent git changes, auth/session code, API handlers, and shell/SQL calls):\n- Check for hardcoded secrets, tokens, or unredacted logging.\n- Check for inverted/missing auth checks, IDOR, injection (SQL/command/XSS), and SSRF.\n- Rank findings by severity (Critical / High / Medium) with exact file paths, line numbers, and minimal concrete fixes.",
  },
  {
    id: "repo-brief",
    slash: "/repo-brief",
    name: "Repo Architecture Brief",
    tagline: "Map entry points, module boundaries, data flow, and where to start in a new repo.",
    category: "architecture",
    tier: "free",
    recommendedMode: "plan",
    prompt:
      "Analyze this workspace and write an Architecture Brief:\n1. Tech stack, build/test commands, and runtime entry points.\n2. Core domain modules and how data flows between them.\n3. Key invariants, conventions, and gotchas a new engineer should know.\n4. Output a compact Mermaid flowchart of the main request/data path.",
  },
  {
    id: "pr-review-swarm",
    slash: "/pr-review-swarm",
    name: "PR Review Swarm (3-Lens)",
    tagline: "Run Correctness, Security, and Test-Coverage lenses in one structured PR verdict.",
    category: "review",
    tier: "pro",
    recommendedMode: "plan",
    prompt:
      "Review the current branch / working tree diff through three distinct specialist lenses, then merge them into one GitHub-ready review:\n- Lens 1 (Correctness & Edge Cases): race conditions, nullability, state drift, regressions.\n- Lens 2 (Security & Trust Boundaries): authz, input validation, secret exposure, supply chain.\n- Lens 3 (Tests & Proof): missing unit/integration coverage, flaky assertions, verification gaps.\nEnd with a single Verdict (Approve / Request Changes) and a prioritized checklist.",
  },
  {
    id: "release-digest",
    slash: "/release-digest",
    name: "Weekly Release Digest",
    tagline: "Group recent commits and PRs by subsystem and draft release-notes.md behind approval.",
    category: "shipping",
    tier: "pro",
    recommendedMode: "plan",
    prompt:
      "Inspect recent git history (last 7 days or since the last tag), group changes by subsystem (Highlights, Features, Fixes, Breaking/Migration notes), strip noisy chore commits, and draft a crisp user-facing `release-notes.md`. Show me the proposed markdown first and ask for approval before writing any file.",
  },
  {
    id: "test-triage",
    slash: "/test-triage",
    name: "Test Failure Triage",
    tagline: "Run the test suite, classify flaky vs real failures, and propose minimal fixes.",
    category: "debug",
    tier: "pro",
    recommendedMode: "act",
    prompt:
      "Run the project's test suite and analyze every failing test:\n1. Classify each failure as a real regression, stale expectation, or flaky environment/timing bug.\n2. Trace each real failure to its exact root cause (file + line).\n3. Propose the smallest possible fix for each issue and verify with tests — do not rewrite unrelated code.",
  },
  {
    id: "incident-triage",
    slash: "/incident-triage",
    name: "Incident Root-Cause Brief",
    tagline: "Correlate error logs, recent deploys, and config changes into a timeline + rollback plan.",
    category: "debug",
    tier: "pro",
    recommendedMode: "plan",
    prompt:
      "Help me triage an active incident. Inspect recent git commits, config changes, and any error logs I paste below. Produce:\n1. Ranked root-cause hypotheses with supporting evidence.\n2. Exact commands to confirm or rule out the top hypothesis.\n3. Safest immediate mitigation / rollback plan and a follow-up permanent fix.\n\nIncident symptoms / logs:\n",
  },
  {
    id: "decision-log",
    slash: "/decision-log",
    name: "Decision Log → CODEVEEN.md",
    tagline: "Extract key engineering decisions and pitfalls into persistent project memory.",
    category: "architecture",
    tier: "pro",
    recommendedMode: "plan",
    prompt:
      "Review our recent work and workspace architecture, then draft a concise update for `CODEVEEN.md` capturing:\n- Core architecture decisions and WHY we chose them.\n- Hard-won pitfalls / things NOT to repeat.\n- Exact build, test, and verification commands.\nShow the proposed diff before writing `CODEVEEN.md`.",
  },
];

export function filterWorkflowPacks(query: string): WorkflowPack[] {
  const q = query.trim().toLowerCase().replace(/^\//, "");
  if (!q) return WORKFLOW_PACKS;
  return WORKFLOW_PACKS.filter(
    (p) =>
      p.slash.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q) ||
      p.tagline.toLowerCase().includes(q) ||
      p.category.includes(q),
  );
}
