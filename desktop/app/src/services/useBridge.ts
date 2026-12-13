// Bridge service hook — owns message state, live updates (watcher
// events + 5s poll fallback), sending with thread continuity, and a
// visible error surface. Providers are loaded separately so a bridge
// event never re-runs provider --version probes (the old reload bug).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildThreads, chainFor } from "../entities/thread";
import type { BridgeMessage, CommandError, Thread } from "../shared/types";
import { parseCommandError } from "./runsStore";
import * as api from "./tauri";

export type SendOptions = {
  threadRoot: string | null;
  provider: string | null;
  attachments: string[];
  model?: string;
  permissionMode?: string;
  runMode?: string;
};

export function useBridge() {
  const [messages, setMessages] = useState<BridgeMessage[] | null>(null);
  const [watching, setWatching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sendError, setSendError] = useState<CommandError | null>(null);
  const busy = useRef(false);

  const reload = useCallback(async () => {
    if (busy.current || !api.isTauri) return;
    busy.current = true;
    try {
      const msgs = await api.listMessages(200);
      setMessages((prev) => {
        if (!prev) return msgs;
        // keep older pages already loaded (paged history, no 300 cap)
        const seen = new Set(msgs.map((m) => m.id));
        const older = prev.filter((m) => !seen.has(m.id));
        return [...msgs, ...older];
      });
      setHasMore(msgs.length >= 200);
      const st = await api.bridgeStatus();
      setWatching(st.watching);
      setError(null);
    } catch (e) {
      // Keep last good messages: a bridge outage must not masquerade as
      // browser-preview mode.
      setWatching(false);
      setError(`Bridge unreachable: ${String(e)}`);
    } finally {
      busy.current = false;
    }
  }, []);

  const send = useCallback(
    async (text: string, opts: SendOptions): Promise<string | null> => {
      const t = text.trim();
      if (!t || sending) return null;
      setSending(true);
      try {
        const id = await api.sendMessage(
          t,
          opts.threadRoot,
          opts.provider,
          opts.attachments,
          opts.model,
          opts.permissionMode,
          opts.runMode,
        );
        setSendError(null);
        setError(null);
        await reload();
        return id;
      } catch (e) {
        const ce = parseCommandError(e);
        setSendError(ce);
        setError(`Send failed: ${ce.message}`);
        return null;
      } finally {
        setSending(false);
      }
    },
    [reload, sending],
  );

  useEffect(() => {
    if (!api.isTauri) return;
    reload();
    const unlisteners = [
      api.onBridgeChanged(() => reload()),
      api.onBridgeStatus((w) => setWatching(w)),
    ];
    const poll = setInterval(() => reload(), 5000);
    return () => {
      clearInterval(poll);
      unlisteners.forEach((u) => u.then((f) => f()).catch(() => {}));
    };
  }, [reload]);

  const threads: Thread[] = useMemo(
    () => (messages ? buildThreads(messages) : []),
    [messages],
  );

  const chain = useCallback(
    (rootId: string) => (messages ? chainFor(messages, rootId) : []),
    [messages],
  );

  const loadMore = useCallback(async () => {
    if (!messages || messages.length === 0 || loadingMore) return;
    setLoadingMore(true);
    try {
      const oldest = messages[messages.length - 1].id;
      const page = await api.listMessagesPaged(200, oldest);
      setHasMore(page.length >= 200);
      setMessages((prev) => {
        if (!prev) return page;
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...page.filter((m) => !seen.has(m.id))];
      });
    } catch (e) {
      setError(`Load more failed: ${String(e)}`);
    } finally {
      setLoadingMore(false);
    }
  }, [messages, loadingMore]);

  return {
    messages,
    threads,
    chain,
    watching,
    error,
    sending,
    reload,
    send,
    setWatching,
    live: messages !== null,
    hasMore,
    loadingMore,
    loadMore,
    sendError,
    setSendError,
  };
}
