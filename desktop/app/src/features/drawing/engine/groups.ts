// Groups — our own code, LLD Canvas v1.
// Groups are a flat concept: nodes sharing a groupId move and select
// together. No nested children, so all existing move/resize/rotate math
// keeps working unchanged.

import type { DesignFile } from "./types";

export function newGroupId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return "group-" + crypto.randomUUID().slice(0, 8);
  }
  return "group-" + Math.random().toString(36).slice(2, 10);
}

/**
 * Group the given nodes. Nodes in different frames form one group per
 * frame (a group never spans frames). Returns the new doc + group ids.
 */
export function groupNodes(
  doc: DesignFile,
  selection: string[]
): { doc: DesignFile; groupIds: string[] } {
  const next: DesignFile = structuredClone(doc);
  const groupIds: string[] = [];
  const wanted = new Set(selection);
  for (const page of next.pages) {
    for (const frame of page.frames) {
      const members = frame.nodes.filter((n) => wanted.has(n.id));
      if (members.length < 2) continue;
      const gid = newGroupId();
      groupIds.push(gid);
      for (const n of members) n.groupId = gid;
    }
  }
  return { doc: next, groupIds };
}

/** Remove the group from every selected node (and its group-mates). */
export function ungroupNodes(doc: DesignFile, selection: string[]): DesignFile {
  const next: DesignFile = structuredClone(doc);
  const gids = new Set<string>();
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (const n of frame.nodes) {
        if (selection.includes(n.id) && n.groupId) gids.add(n.groupId);
      }
    }
  }
  if (gids.size === 0) return next;
  for (const page of next.pages) {
    for (const frame of page.frames) {
      for (const n of frame.nodes) {
        if (n.groupId && gids.has(n.groupId)) delete n.groupId;
      }
    }
  }
  return next;
}

/**
 * Expand a selection so that clicking one member selects its whole group.
 * Locked members are still included (a locked node in a group moves with
 * the group only if the group itself is dragged — the move code filters
 * locked nodes, so they stay put; selection still shows the group).
 */
export function expandSelectionWithGroups(
  doc: DesignFile,
  selection: string[]
): string[] {
  const out = new Set(selection);
  for (const page of doc.pages) {
    for (const frame of page.frames) {
      const byGroup = new Map<string, string[]>();
      for (const n of frame.nodes) {
        if (!n.groupId) continue;
        const list = byGroup.get(n.groupId) ?? [];
        list.push(n.id);
        byGroup.set(n.groupId, list);
      }
      for (const n of frame.nodes) {
        if (selection.includes(n.id) && n.groupId) {
          for (const id of byGroup.get(n.groupId) ?? []) out.add(id);
        }
      }
    }
  }
  return [...out];
}

/** Group ids present in a frame, in first-appearance order. */
export function groupsInFrame(
  doc: DesignFile,
  frameId: string
): string[] {
  const out: string[] = [];
  for (const page of doc.pages) {
    for (const frame of page.frames) {
      if (frame.id !== frameId) continue;
      for (const n of frame.nodes) {
        if (n.groupId && !out.includes(n.groupId)) out.push(n.groupId);
      }
    }
  }
  return out;
}
