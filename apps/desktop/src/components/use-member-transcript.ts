import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionDetail } from "@asterdesk/shared";
import { api } from "../lib/api";
import { projectTranscriptEvent } from "../lib/project-transcript-event";
import { mergeLiveSessionMessages } from "../lib/session-transcript";
import { useAppStore } from "../stores/app-store";

/** A read-only paged transcript. Streaming shares the canonical event reducer. */
export function useMemberTranscript(sessionId: string) {
  const [messages, setMessages] = useState<SessionDetail["messages"]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retryVersion, setRetryVersion] = useState(0);
  const [hasMoreBefore, setHasMore] = useState(false);
  const before = useRef(0);
  const epoch = useRef(0);
  const paging = useRef(false);
  const report = (error: unknown) => useAppStore.getState().showToast(
    error instanceof Error ? error.message : String(error), { variant: "error" });

  const loadOlder = useCallback(async () => {
    if (paging.current || before.current <= 0) return;
    paging.current = true;
    const generation = epoch.current;
    try {
      const { session } = await api.getSession(sessionId, { messageBefore: before.current,
        conversationLimit: 50, contentLimit: 64 * 1024, toolContentLimit: 4096 });
      if (generation !== epoch.current || !session) return;
      before.current = session.messageStart ?? 0;
      setHasMore(Boolean(session.hasMoreBefore));
      setMessages(current => mergeLiveSessionMessages(session.messages, current));
    } catch (error) { if (generation === epoch.current) report(error); }
    finally { if (generation === epoch.current) paging.current = false; }
  }, [sessionId]);

  useEffect(() => {
    setLoading(true);
    setFailed(false);
    paging.current = false;
    const generation = ++epoch.current;
    let current: SessionDetail["messages"] = [];
    let loaded = false;
    const buffered: Parameters<typeof projectTranscriptEvent>[1][] = [];
    const off = api.onAgentEvent(envelope => {
      if (envelope.sessionId !== sessionId) return;
      if (!loaded) { buffered.push(envelope); return; }
      setMessages(previous => projectTranscriptEvent(previous, envelope));
    });
    void api.getSession(sessionId, { conversationLimit: 50, contentLimit: 64 * 1024, toolContentLimit: 4096 })
      .then(({ session }) => {
        if (generation !== epoch.current) return;
        current = session?.messages ?? [];
        // Snapshot text is authoritative through its last persisted row. Apply
        // only later frames; completed rows replace provisional identities.
        const persisted = new Set(current.filter(row => row.status !== "streaming" && row.toolStatus !== "running").map(row => row.id));
        for (const envelope of buffered) {
          const event = envelope.event;
          if ("message" in event && persisted.has(event.message.id)) continue;
          if ("toolCallId" in event && persisted.has(event.toolCallId)) continue;
          current = projectTranscriptEvent(current, envelope);
        }
        loaded = true;
        before.current = session?.messageStart ?? 0;
        setHasMore(Boolean(session?.hasMoreBefore));
        setMessages(current);
      }).catch(error => {
        if (generation !== epoch.current) return;
        loaded = true;
        for (const envelope of buffered) current = projectTranscriptEvent(current, envelope);
        setMessages(current);
        setFailed(true);
        report(error);
      })
      .finally(() => { if (generation === epoch.current) setLoading(false); });
    return () => { ++epoch.current; off(); };
  }, [sessionId, retryVersion]);
  return { messages, loading, failed, retry: () => setRetryVersion(version => version + 1), hasMoreBefore, loadOlder };
}
