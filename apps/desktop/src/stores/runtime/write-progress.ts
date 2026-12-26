import type { AgentEventEnvelope, UiMessage } from "@asterdesk/shared";

type Preview = Extract<AgentEventEnvelope["event"], { type: "write_progress" }>;
type Generation = {
  owner?: string;
  calls: Map<string, Preview>;
  pending: UiMessage[];
};

/** Pending rows belong to the view only. Ticks notify just the matching counter. */
export function createWriteProgress() {
  const sessions = new Map<string, Generation>();
  // The undefined key tracks row membership and labels, not counts.
  const listeners = new Map<string, Map<string | undefined, Set<() => void>>>();

  function notify(sessionId: string, callId?: string) {
    listeners.get(sessionId)?.get(callId)?.forEach(listener => listener());
  }

  function clear(sessionId: string) {
    const generation = sessions.get(sessionId);
    if (!generation) return;
    sessions.delete(sessionId);
    if (generation.pending.length) notify(sessionId);
    for (const id of generation.calls.keys()) notify(sessionId, id);
  }

  function observe({ sessionId, event, parentToolCallId, ts }: AgentEventEnvelope) {
    if (parentToolCallId) return;
    const generation = sessions.get(sessionId);
    switch (event.type) {
      case "message_start":
      case "message_update":
        if (event.message.role !== "assistant" ||
            (event.type === "message_update" && event.stream === "delta")) return;
        // A retry may reuse the same assistant id but replaces its snapshot.
        clear(sessionId);
        if (event.message.status === "streaming") {
          sessions.set(sessionId, { owner: event.message.id, calls: new Map(), pending: [] });
        }
        return;
      case "write_progress": {
        const { toolCallId, toolName, path, lines } = event;
        if (!generation?.owner || generation.owner !== event.messageId || !toolCallId ||
            !Number.isSafeInteger(lines) || lines < 0) return;
        const last = generation.calls.get(toolCallId);
        const sameLabel = last?.toolName === toolName && last.path === path;
        if (sameLabel && last.lines === lines) return;
        generation.calls.set(toolCallId, event);
        if (!sameLabel) {
          const row: UiMessage = {
            id: `pending:${toolCallId}`, role: "tool", content: "", status: "streaming",
            createdAt: new Date(ts).toISOString(), toolCallId, toolName, toolStatus: "running",
            toolArgs: path ? { path } : {},
          };
          generation.pending = last
            ? generation.pending.map(item => item.toolCallId === toolCallId ? row : item)
            : [...generation.pending, row];
          notify(sessionId);
        }
        notify(sessionId, toolCallId);
        return;
      }
      case "message_end":
        if (event.message.role !== "assistant" || !generation ||
            generation.owner !== (event.replacesMessageId ?? event.message.id)) return;
        // Successful generation ends before execution starts. Freeze the last sample.
        if (event.message.status === "complete") generation.owner = undefined;
        else clear(sessionId);
        return;
      case "tool_start":
      case "tool_end": {
        const id = event.toolCallId;
        if (!generation?.calls.has(id)) return;
        const pending = generation.pending.filter(item => item.toolCallId !== id);
        if (pending.length !== generation.pending.length) {
          generation.pending = pending;
          notify(sessionId);
        }
        if (event.type === "tool_end" || event.toolName !== generation.calls.get(id)?.toolName) {
          generation.calls.delete(id);
          notify(sessionId, id);
        }
        return;
      }
      case "status":
        if (event.status.activity?.phase === "retrying") clear(sessionId);
        return;
      case "agent_start":
      case "turn_start":
      case "turn_end":
      case "agent_end":
      case "error":
        clear(sessionId);
    }
  }

  return {
    observe,
    clear,
    getPending: (sessionId: string) => sessions.get(sessionId)?.pending,
    getSnapshot: (sessionId: string, callId: string) => sessions.get(sessionId)?.calls.get(callId),
    subscribe(sessionId: string, listener: () => void, callId?: string) {
      const group = listeners.get(sessionId) ?? new Map<string | undefined, Set<() => void>>();
      listeners.set(sessionId, group);
      const subscribers = group.get(callId) ?? new Set<() => void>();
      group.set(callId, subscribers);
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) group.delete(callId);
        if (!group.size) listeners.delete(sessionId);
      };
    },
  };
}
