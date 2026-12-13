// Thread entity — pure grouping logic over bridge messages.
// A thread is a root message plus every reply that carries its id in
// thread_root (or chains to it through interruption_of for old data).
import { firstLine, fmtTime } from "../shared/format";
import type { BridgeMessage, Thread } from "../shared/types";

export function rootIdOf(
  m: BridgeMessage,
  byId: Map<string, BridgeMessage>,
): string {
  if (m.thread_root) return m.thread_root;
  let cur = m;
  const seen = new Set<string>();
  while (cur.interruption_of && byId.has(cur.interruption_of) && !seen.has(cur.id)) {
    seen.add(cur.id);
    cur = byId.get(cur.interruption_of)!;
    if (cur.thread_root) return cur.thread_root;
  }
  return cur.id;
}

export function buildThreads(messages: BridgeMessage[]): Thread[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const groups = new Map<string, BridgeMessage[]>();
  for (const m of messages) {
    const r = rootIdOf(m, byId);
    groups.set(r, [...(groups.get(r) || []), m]);
  }
  const threads: Thread[] = [...groups.entries()].map(([rid, chain]) => {
    const sorted = [...chain].sort((a, b) => a.id.localeCompare(b.id));
    const root = sorted[0];
    const latest = sorted[sorted.length - 1];
    const status: Thread["status"] = chain.some((m) => m.status === "working")
      ? "working"
      : chain.some((m) => m.status === "queued")
        ? "queued"
        : latest.status === "failed"
          ? "failed"
          : latest.status === "cancelled"
            ? "cancelled"
            : latest.status === "interrupted"
              ? "interrupted"
              : "done";
    return {
      id: rid,
      title: firstLine(root.text),
      sub: latest.reply
        ? firstLine(latest.reply.replace(/[#*`]/g, ""), 60)
        : latest.live_status ||
          (status === "queued"
            ? "Queued — waiting to be claimed"
            : status === "working"
              ? "Working on it…"
              : "Done"),
      time: fmtTime(latest),
      status,
      cwd: root.cwd,
      source: root.source || "bridge",
      sources: [...new Set(chain.map((m) => m.source || "bridge"))],
      count: chain.length,
      latestId: latest.id,
      provider: latest.provider,
    };
  });
  const rank = (t: Thread) => (t.status === "done" ? 1 : 0);
  return threads.sort(
    (a, b) => rank(a) - rank(b) || b.latestId.localeCompare(a.latestId),
  );
}

export function chainFor(
  messages: BridgeMessage[],
  rootId: string,
): BridgeMessage[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  return messages
    .filter((m) => rootIdOf(m, byId) === rootId)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Team threads: anything that arrived from a surface other than this
 *  desktop app (VS Code, terminal, voice, other agents on the mailbox). */
export function isTeamThread(t: Thread): boolean {
  return t.sources.some((s) => s !== "desktop");
}
