import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { useAppStore } from "../stores/app-store";
import { buildTranscriptEntries } from "../lib/assistant-turns";
import { ToolDetailSessionContext } from "../lib/tool-detail-session-context";
import { ReadonlyAssistantTurn } from "../features/chat/transcript/SubagentTranscript";
import { AssistantErrorMessage } from "../features/chat/transcript/shared";
import { CompactionRow } from "../features/chat/transcript/AssistantTurn";
import { RunActivityIndicator } from "../features/chat/transcript/ActivityGroup";
import { Markdown } from "./Markdown";
import { PermissionCard } from "./PermissionCard";
import { AskToolCard } from "./AskToolCard";
import { PlanApprovalBar } from "./PlanApprovalBar";

const EMPTY: UiMessage[] = [];

/** Read-only rows reuse the Agent process/tool UI without main-session mutation actions. */
export function SideAskConversation({
  sessionId,
}: {
  sessionId: string;
}) {
  const { t } = useTranslation();
  // Host UI history already excludes the inherited snapshot, including paged reads.
  const messages = useAppStore((state) => state.retainedTranscripts[sessionId] ?? EMPTY);
  const running = useAppStore((state) =>
    Boolean(state.runningSessions[sessionId] || state.agentStatuses[sessionId]?.isRunning),
  );
  const activity = useAppStore((state) => state.agentStatuses[sessionId]?.activity);
  const permissions = useAppStore((state) => state.pendingPermissions[sessionId]);
  const asks = useAppStore((state) => state.pendingAsks[sessionId]);
  const plan = useAppStore((state) => state.pendingPlans[sessionId]);
  const compactions = useAppStore((state) => state.sessionCompactions[sessionId]);
  const sessionPermission = useAppStore(
    (state) => state.sessions.find((row) => row.id === sessionId)?.permissionMode,
  );
  const globalPermission = useAppStore((state) => state.settings?.defaultPermissionMode ?? "ask");
  const permissionMode =
    sessionPermission && sessionPermission !== "inherit" ? sessionPermission : globalPermission;
  const entries = useMemo(
    () => buildTranscriptEntries(messages, compactions).entries,
    [messages, compactions],
  );
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, running, asks, permissions]);
  return (
    <ToolDetailSessionContext.Provider value={sessionId}>
      <div
        className="sideask-conversation"
        role="log"
        aria-live="polite"
        ref={scroll}
        onScroll={() => {
          const node = scroll.current;
          if (node) follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
        }}
      >
        <div className="thread-content">
          {entries.map((entry) =>
            entry.kind === "assistant-turn" ? (
              <ReadonlyAssistantTurn
                key={entry.id}
                entry={entry}
                isActive={running && entry === entries.at(-1)}
              />
            ) : entry.kind === "assistant-error" ? (
              <AssistantErrorMessage key={entry.message.id} message={entry.message} />
            ) : entry.kind === "message" ? (
              <div
                className={`message-row ${entry.message.role}`}
                key={entry.message.id}
                data-message-id={entry.message.id}
              >
                <div className="message-col">
                  <div className="message-bubble">
                    <Markdown source={entry.message.content} renderDiagrams={false} />
                  </div>
                </div>
              </div>
            ) : (
              <CompactionRow key={entry.mark.id} mark={entry.mark} />
            ),
          )}
          {running && activity ? <RunActivityIndicator activity={activity} /> : null}
          {!messages.length && !running ? <p>{t("chat.sideAskNoReply")}</p> : null}
          {permissions?.[0] ? (
            <PermissionCard
              key={permissions[0].requestId}
              permission={permissions[0]}
              queued={permissions.length - 1}
            />
          ) : null}
          {asks?.[0] ? (
            <AskToolCard key={asks[0].requestId} request={asks[0]} queued={asks.length - 1} />
          ) : null}
          {plan?.status === "pending" ? (
            <PlanApprovalBar proposal={plan} permissionMode={permissionMode} />
          ) : null}
        </div>
      </div>
    </ToolDetailSessionContext.Provider>
  );
}
