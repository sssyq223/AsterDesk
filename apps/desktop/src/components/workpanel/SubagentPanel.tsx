import { useLayoutEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { findSubagentConversation as findSelectedSubagent } from "../../lib/subagent-transcript";
import {
  collectDelegationFailures,
  collectDelegationStatuses,
  collectDelegationTimings,
  type DelegationFailure,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../lib/subagent-topology";
import { type SubagentPanelSelection } from "../../lib/subagent-panel";
import { useAppStore } from "../../stores/app-store";
import { useFollowScroll } from "../../hooks/use-follow-scroll";
import { useTranscriptView } from "../../hooks/use-transcript-view";
import { useTranscriptSearchFocus } from "../../hooks/use-transcript-search-focus";
import { IconArrowDown } from "../icons";
import { DisclosureAnchorContext } from "../../lib/disclosure-anchor-context";
import { TooltipButton } from "../ui";
import { SubagentDetail } from "../ChatTranscript";
import { ToolDetailSessionContext } from "../../lib/tool-detail-session-context";

export function SubagentPanel({ selection }: { selection: SubagentPanelSelection }) {
  const { t } = useTranslation();
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const transcript = useTranscriptView(selection.sessionId);
  const { messages } = transcript;
  const searchTarget = selection.searchRequestId === transcript.focus?.requestId ? transcript.focus : null;
  const isRunning = useAppStore(
    (state) => state.runningSessions[selection.sessionId] ?? false,
  );
  const selected = useMemo(
    () => findSelectedSubagent(messages, selection.delegationId),
    [messages, selection.delegationId],
  );
  // Delegates outlive a stopped parent turn (D352), so this panel must not
  // read `isRunning` as "my subagent is over": the runtime's survivor list
  // is what keeps the open card live.
  const liveDelegationIds = useAppStore(
    (state) => state.agentStatuses[selection.sessionId]?.runningDelegationIds,
  );
  const delegationStatuses = useMemo<ReadonlyMap<string, SubagentOutcome>>(
    () =>
      selected
        ? collectDelegationStatuses(selected.turnActivityItems, {
            turnLive: isRunning,
            ...(liveDelegationIds ? { liveDelegationIds } : {}),
          })
        : new Map(),
    [isRunning, liveDelegationIds, selected],
  );
  const delegationFailures = useMemo<ReadonlyMap<string, DelegationFailure>>(
    () =>
      selected
        ? collectDelegationFailures(selected.turnActivityItems)
        : new Map(),
    [selected],
  );
  const delegationTimings = useMemo<ReadonlyMap<string, SubagentTiming>>(
    () =>
      selected
        ? collectDelegationTimings(selected.turnActivityItems)
        : new Map(),
    [selected],
  );
  const {
    scrollRef,
    contentRef,
    showJump,
    handleScroll,
    jumpToLatest,
    scheduleFollowScroll,
    releaseFollow,
    disclosureAnchorNotifier,
  } = useFollowScroll();

  useLayoutEffect(() => {
    if (!searchTarget) jumpToLatest();
  }, [jumpToLatest, selection.delegationId, searchTarget]);

  useLayoutEffect(() => {
    scheduleFollowScroll();
  }, [messages, scheduleFollowScroll]);

  useTranscriptSearchFocus({
    target: searchTarget,
    source: messages.find((message) => message.id === searchTarget?.messageId)?.content ?? "",
    scrollRef,
    contentRef,
    contentVersion: messages,
    onNavigate: releaseFollow,
  });

  return (
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
    <section
      id="subagent-panel"
      className="subagent-panel"
      role="complementary"
      aria-labelledby="subagent-panel-title"
      data-testid="subagent-panel"
    >
      <div
        ref={scrollRef}
        data-scroll-owner="follow"
        className="subagent-panel-scroll"
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        tabIndex={0}
      >
        <div ref={contentRef}>
          {selected ? (
            <ToolDetailSessionContext.Provider value={activeSessionId === selection.sessionId ? selection.sessionId : undefined}>
            <SubagentDetail
              message={selected.item.message}
              {...(selected.item.delegate
                ? { delegate: selected.item.delegate }
                : {})}
              delegationStatuses={delegationStatuses}
              delegationFailures={delegationFailures}
              delegationTimings={delegationTimings}
            />
            </ToolDetailSessionContext.Provider>
          ) : (
            <div className="subagent-panel-empty" role="status">
              {t("panel.subagentEmpty")}
            </div>
          )}
        </div>
      </div>
      {showJump ? (
        <TooltipButton
          type="button"
          className="jump-latest-btn subagent-panel-jump"
          tooltip={t("chat.scrollToBottom")}
          ariaLabel={t("chat.scrollToBottom")}
          onClick={jumpToLatest}
        >
          <IconArrowDown size={14} />
        </TooltipButton>
      ) : null}
      <span id="subagent-panel-title" className="sr-only">
        {activeSessionId === selection.sessionId
          ? t("panel.subagent")
          : t("panel.subagentEmpty")}
      </span>
    </section>
    </DisclosureAnchorContext.Provider>
  );
}
