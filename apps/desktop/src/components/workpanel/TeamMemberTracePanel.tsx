import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionDetail } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import type { TeamMemberTraceSelection } from "../../stores/app-state";
import { SubagentPanel } from "./SubagentPanel";
import { MemberTraceContext } from "../../lib/tool-detail-session-context";
import { ChatTranscript } from "../ChatTranscript";

const TRANSCRIPT_LIMIT = 50;

/** Read-only member transcript hosted beside the shared team discussion. */
export function TeamMemberTracePanel({ selection }: { selection: TeamMemberTraceSelection }) {
  const child = useAppStore(state => state.subagentPanel);
  const [messages, setMessages] = useState<SessionDetail["messages"]>([]);
  const [loading, setLoading] = useState(true);
  const requestId = useRef(0);
  const isRunning = useAppStore((state) => state.runningSessions[selection.memberSessionId] ?? false);

  const refresh = useCallback(async () => {
    const currentRequest = ++requestId.current;
    try {
      const result = await api.getSession(selection.memberSessionId, {
        conversationLimit: TRANSCRIPT_LIMIT,
        contentLimit: 64 * 1024,
        toolContentLimit: 4096,
      });
      if (requestId.current !== currentRequest) return;
      setMessages(result.session?.messages ?? []);
    } catch (error) {
      if (requestId.current !== currentRequest) return;
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
    } finally {
      if (requestId.current === currentRequest) setLoading(false);
    }
  }, [selection.memberSessionId]);

  useEffect(() => {
    void refresh();
    const off = api.onAgentEvent((event) => {
      if (event.sessionId === selection.memberSessionId &&
        ["message_end", "tool_end", "agent_end"].includes(event.event.type)) {
        void refresh();
      }
    });
    return () => {
      requestId.current += 1;
      off();
    };
  }, [refresh, selection.memberSessionId]);

  return (
    <MemberTraceContext.Provider value={true}>
      {child?.sessionId === selection.memberSessionId ? (
        <SubagentPanel selection={child} memberMessages={messages} />
      ) : (
        <section className="subagent-panel" data-testid="team-member-trace-panel" aria-label={selection.memberName}>
          <ChatTranscript
            sessionId={selection.memberSessionId}
            messages={messages}
            isRunning={isRunning}
            sessionLoading={loading}
            settleInitial={messages.length > 0}
            paneVisible
          />
        </section>
      )}
    </MemberTraceContext.Provider>
  );
}
