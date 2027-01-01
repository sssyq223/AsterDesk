import { memo, useMemo, useState } from "react";
import { useAssistantPresentation } from "../lib/assistant-presentation";

import { AssistantChatIdentity, AssistantWelcome } from "./AssistantChatIdentity";
import { AssistantPersonaDialog } from "./AssistantPersonaDialog";
import { AssistantTopRightBar } from "./AssistantTopRightBar";
import { useTranslation } from "react-i18next";
import { Composer } from "./Composer";
import { HomeMascotLogo } from "./HomeMascotLogo";
import { HomeProjectSwitcher } from "./HomeProjectSwitcher";
import { IconX } from "./icons";
import { TooltipButton } from "./ui";
import { OnboardingChecklist } from "./OnboardingChecklist";
import { SessionPane } from "./SessionPane";
import { ConversationWidthHandles } from "./ConversationWidthHandles";
import { useAppStore } from "../stores/app-store";
import { isRemoteProjectPath } from "../lib/sidebar-session-groups";
import { headPermission } from "../lib/pending-permissions";
import { headAsk } from "../lib/pending-asks";
import { assistantErrorRecovery } from "../lib/assistant-error-recovery";

const StableComposer = memo(Composer);

function i18nHasError(t: (key: string) => string, code: string) {
  const key = `errors.${code}`;
  return t(key) !== key;
}

function projectName(path?: string | null, name?: string | null) {
  if (name) return name;
  if (!path) return null;
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

/**
 * Top-level chat page surface.
 *
 * Holds the retained session panes (ADR 0137). Every session the user has
 * visited recently keeps its own mounted `SessionPane`, bounded by
 * `RETAINED_SESSION_PANE_LIMIT`; switching reveals the destination pane and
 * hides the others, so no transcript is rebuilt and no frame is dimmed. Only a
 * session with no retained pane has to wait, and that wait is marked by the
 * progress track alone while the current pane stays on screen.
 *
 * The empty/transcript branches can remount the composer. Keep the resolved
 * assistant presentation at this stable surface so that remounting never
 * temporarily paints an ordinary composer while identity is reloaded.
 */
export const ChatSurface = memo(function ChatSurface() {
  const { t } = useTranslation();
  const [assistantSettingsOpen, setAssistantSettingsOpen] = useState(false);
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const selectingSessionId = useAppStore((state) => state.selectingSessionId);
  const retainedSessionIds = useAppStore((state) => state.retainedSessionIds);
  const messages = useAppStore((state) => state.messages);
  const selectingSessionHasHistory = useAppStore((state) => {
    if (!state.selectingSessionId) return false;
    const summary = state.sessions.find(
      (session) => session.id === state.selectingSessionId,
    );
    // A missing summary can only be a transient catalog race. Keep the pane
    // visible in that case so an old session never falls back to the home hero
    // for one frame while its detail is being read.
    if (!summary) return true;
    return (
      summary.messageCount > 0 ||
      (state.sessionHistory[state.selectingSessionId]?.messageStart ?? 0) > 0
    );
  });
  // The notice only offers the owning settings page. It no longer replays the
  // prompt: that replay truncated the transcript from the last user message,
  // which erased the whole session when the failed turn was its only one. A
  // failed turn is continued by the user's own next message.
  const workspace = useAppStore((state) => state.workspace);
  const error = useAppStore((state) => state.error);
  const errorCode = useAppStore((state) => state.errorCode);
  const { settingsTab: errorSettingsTab } = assistantErrorRecovery(errorCode);
  const activeSession = useAppStore((state) =>
    state.activeSessionId
      ? state.sessions.find((session) => session.id === state.activeSessionId)
      : undefined,
  );

  // A pending permission or ask is itself transcript content, so the empty
  // state must yield to it. Each pane subscribes to its own queues; the surface
  // only needs the visible session's to choose between empty state and panes.
  const activePermission = useAppStore((state) =>
    state.activeSessionId
      ? headPermission(state.pendingPermissions, state.activeSessionId)
      : undefined,
  );
  const askPending = useAppStore((state) =>
    Boolean(
      state.activeSessionId &&
        headAsk(state.pendingAsks, state.activeSessionId),
    ),
  );

  const heroProject = useMemo(
    () =>
      activeSession?.projectPath?.trim()
        ? projectName(activeSession.projectPath, workspace?.name)
        : null,
    [activeSession?.projectPath, workspace?.name],
  );
  const isTemporarySession = Boolean(
    activeSessionId && activeSession && !activeSession.projectPath?.trim(),
  );
  const emptyTitleParts = useMemo(() => {
    const marker = "__PROJECT__";
    const template = t("chat.emptyTitleInProject", { project: marker });
    const [before = "", after = ""] = template.split(marker);
    return { before, after };
  }, [t]);

  // The head of the retained order is the session on screen. It equals
  // `activeSessionId` except during a cold switch, where the destination has no
  // pane yet: the surface then keeps showing the pane it already has instead of
  // blanking or dimming it, and the store promotes the destination once its
  // transcript commits.
  const visibleSessionId = retainedSessionIds[0] ?? selectingSessionId;
  // Only a cold switch is a wait worth marking. Once the destination is the
  // visible pane the user is already reading it, so a warm switch (including
  // re-selecting the session already on screen) shows no progress track even
  // though revalidation may still be in flight.
  const sessionSwitching =
    Boolean(selectingSessionId) && selectingSessionId !== visibleSessionId;
  // Change marker: a cold session is promoted to its own pane before the uncapped detail read
  // finishes. Keep that pane visible while its background snapshot hydrates;
  // otherwise the empty-state hero would hide the very split view we just
  // revealed.
  const sessionHydrating = Boolean(
    selectingSessionId && selectingSessionHasHistory,
  );

  // A cold selection starts before the destination pane has been promoted.
  // Keep a pane in the tree for that interval as well; otherwise the first
  // render falls through to the home hero and looks like a blank page until
  // the full transcript read completes.
  const assistant = useAssistantPresentation(activeSessionId);
  const paneSessionIds =
    retainedSessionIds.length > 0
      ? retainedSessionIds
      : selectingSessionId
        ? [selectingSessionId]
        : retainedSessionIds;

  const hasTranscript =
    Boolean(activePermission) ||
    askPending ||
    messages.some((message) => {
      const hasContent = Boolean((message.content || "").trim());
      const hasThinking =
        typeof message.thinking === "string" &&
        Boolean(message.thinking.trim());
      if (message.role === "assistant") return hasContent || hasThinking;
      return hasContent || message.role === "tool";
    });
  // The empty state belongs to the session on screen. While a cold switch is
  // still resolving, the visible pane keeps its own transcript, so the hero must
  // not take over just because the destination projection is still empty.
  const showEmptyState =
    !hasTranscript &&
    !sessionHydrating &&
    (!visibleSessionId || visibleSessionId === activeSessionId);
  if (workspace && isRemoteProjectPath(workspace.path) && !activeSessionId) {
    return (
      <div className="chat-surface route-surface">
        <div className="home-main-content">
          <div className="empty-hero">
            <h1><HomeProjectSwitcher name={workspace.name} path={workspace.path} /></h1>
            <p role="status">{t("project.remoteReadOnly")}</p>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div
      className={`chat-surface route-surface${assistant ? " assistant-chat-surface" : ""}${sessionSwitching ? " session-switching" : ""}`}
      aria-busy={sessionSwitching}
    >
      {sessionSwitching ? (
        <div className="session-switch-progress" aria-hidden>
          <span />
        </div>
      ) : null}
      {assistant ? <AssistantChatIdentity key={activeSessionId} sessionId={activeSessionId} /> : null}
      {assistant && activeSessionId && showEmptyState ? (
        <AssistantTopRightBar key={`bar-empty:${activeSessionId}`} sessionId={activeSessionId} />
      ) : null}
      {assistantSettingsOpen ? (
        <AssistantPersonaDialog initialTab="model" onClose={() => setAssistantSettingsOpen(false)} />
      ) : null}

      <ConversationWidthHandles />
      {showEmptyState ? (
        <div
          className="home-main-content"
          data-testid="home-empty"
          data-home-session-kind={
            heroProject ? "project" : isTemporarySession ? "temporary" : "empty"
          }
        >
          <div className="home-scroll">
            <div className="home-stack-inner">
              <div className="empty-hero">
                {assistant ? <AssistantWelcome /> : <>
                <div
                  className="empty-hero-icon"
                  data-testid="home-icon"
                  aria-hidden
                >
                  <HomeMascotLogo />
                </div>
                <h1>
                  {heroProject ? (
                    <>
                      {emptyTitleParts.before}
                      <HomeProjectSwitcher name={heroProject} path={workspace?.path || activeSession?.projectPath || null} />
                      {emptyTitleParts.after}
                    </>
                  ) : isTemporarySession ? (
                    t("chat.emptyTitleTemporary")
                  ) : (
                    t("chat.emptyTitle")
                  )}
                </h1>
                </>}
              </div>
              {!assistant ? <OnboardingChecklist /> : null}
            </div>
          </div>
          <div className="home-composer-wrap">
            <StableComposer variant="home" assistantPresentation={assistant} />
          </div>
        </div>
      ) : (
        <>
          <div className="session-panes">
            {paneSessionIds.map((id) => (
              <SessionPane
                key={id}
                sessionId={id}
                visible={id === visibleSessionId}
              />
            ))}
          </div>
          <StableComposer variant="docked" assistantPresentation={assistant} />
        </>
      )}

      {error ? (
        <div className="chat-error-layer">
          <div className="chat-error-notice">
            <span title={error ?? undefined}>
              {errorCode && i18nHasError(t, errorCode)
                ? t(`errors.${errorCode}`)
                : error}
            </span>
            {errorSettingsTab && (
              <button
                type="button"
                className="chat-error-action"
                onClick={() => {
                  if (assistant && errorSettingsTab === "agent") {
                    setAssistantSettingsOpen(true);
                    return;
                  }
                  const store = useAppStore.getState();
                  store.setSettingsTab(errorSettingsTab);
                  store.setPage("settings");
                }}
              >
                {t("errors.action.openSettings")}
              </button>
            )}
            <TooltipButton
              type="button"
              tooltip={t("errors.action.dismiss")}
              ariaLabel={t("errors.action.dismiss")}
              className="chat-error-dismiss"
              onClick={() => useAppStore.getState().clearError()}
            >
              <IconX size={13} />
            </TooltipButton>
          </div>
        </div>
      ) : null}
    </div>
  );
});
