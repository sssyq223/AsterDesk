import type { AgentEventEnvelope } from "@asterdesk/shared";

type Preview = Extract<AgentEventEnvelope["event"], { type: "write_progress" }>;

/** One live assistant per session. Never update the transcript or the app store on a tick. */
export function createWriteProgress() {
  const owners = new Map<string, string>();
  const previews = new Map<string, Preview>();
  const listeners = new Map<string, Set<() => void>>();

  function notify(sessionId: string) {
    listeners.get(sessionId)?.forEach(listener => listener());
  }

  function clear(sessionId: string) {
    owners.delete(sessionId);
    if (previews.delete(sessionId)) notify(sessionId);
  }

  function observe({ sessionId, event, parentToolCallId }: AgentEventEnvelope) {
    if (parentToolCallId) return;
    switch (event.type) {
      case "message_start":
      case "message_update":
        if (event.message.role !== "assistant" ||
            (event.type === "message_update" && event.stream === "delta")) return;
        // A retry may reuse the same assistant id but replaces its snapshot.
        clear(sessionId);
        if (event.message.status === "streaming") owners.set(sessionId, event.message.id);
        return;
      case "write_progress": {
        if (owners.get(sessionId) !== event.messageId || !Number.isSafeInteger(event.lines) || event.lines < 0) return;
        const last = previews.get(sessionId);
        if (last && last.lines === event.lines && last.toolName === event.toolName && last.path === event.path) return;
        previews.set(sessionId, event);
        notify(sessionId);
        return;
      }
      case "message_end":
        if (event.message.role === "assistant" && owners.get(sessionId) === (event.replacesMessageId ?? event.message.id)) clear(sessionId);
        return;
      case "status":
        if (event.status.activity?.phase === "retrying") clear(sessionId);
        return;
      case "agent_start":
      case "turn_start":
      case "tool_start":
      case "turn_end":
      case "agent_end":
      case "error":
        clear(sessionId);
    }
  }

  return {
    observe,
    clear,
    getSnapshot: (sessionId: string) => previews.get(sessionId),
    subscribe(sessionId: string, listener: () => void) {
      const subscribers = listeners.get(sessionId) ?? new Set();
      listeners.set(sessionId, subscribers);
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) listeners.delete(sessionId);
      };
    },
  };
}
