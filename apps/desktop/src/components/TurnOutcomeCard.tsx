import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import type { UiMessage } from "@asterdesk/shared";
import type { AgentTurnResult } from "../stores/app-store";
import { IconCircleAlert } from "./icons";

const CONTINUE_WINDOW_MS = 30 * 60 * 1000;

type TurnOutcomeCardProps = {
  messages: UiMessage[];
  result?: AgentTurnResult;
};

function latestTurnMessages(messages: UiMessage[]) {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  return lastUserIndex < 0 ? messages : messages.slice(lastUserIndex + 1);
}

function latestUserCreatedAtMs(messages: UiMessage[]): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role !== "user") continue;
    const time = Date.parse(messages[index].createdAt);
    return Number.isFinite(time) ? time : undefined;
  }
  return undefined;
}

export function TurnOutcomeCard({
  messages,
  result,
}: TurnOutcomeCardProps) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!result || result.status === "completed") return;
    if (!Number.isFinite(result.finishedAt)) return;
    const remaining = result.finishedAt + CONTINUE_WINDOW_MS - Date.now();
    if (remaining <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), remaining + 100);
    return () => window.clearTimeout(timer);
  }, [result]);

  if (!result || result.status === "completed") return null;

  if (
    Number.isFinite(result.finishedAt) &&
    now - result.finishedAt > CONTINUE_WINDOW_MS
  ) {
    return null;
  }

  const latestUserStartedAt = latestUserCreatedAtMs(messages);
  if (
    latestUserStartedAt !== undefined &&
    Number.isFinite(result.finishedAt) &&
    result.finishedAt < latestUserStartedAt
  ) {
    return null;
  }

  const tail = latestTurnMessages(messages);
  const hasInlineError = tail.some((message) => Boolean(message.error));
  if (hasInlineError) return null;

  const toolCount = tail.filter((message) => message.role === "tool").length;
  const hasVisibleTurn = tail.some(
    (message) =>
      Boolean(message.content.trim()) ||
      message.role === "tool" ||
      Boolean(message.error),
  );

  if (!hasVisibleTurn) return null;

  return (
    <section
      className="turn-outcome-card failed"
      data-testid="turn-outcome-card"
      data-outcome="failed"
      role="status"
      aria-live="polite"
    >
      <div className="turn-outcome-heading">
        <span className="turn-outcome-icon" aria-hidden>
          <IconCircleAlert size={16} />
        </span>
        <div className="turn-outcome-copy">
          <strong>{t("chat.resultNeedsAttention")}</strong>
          <span>{t("chat.resultFailedBody")}</span>
        </div>
      </div>
      {toolCount > 0 ? (
        <div className="turn-outcome-stats">
          <span>{t("chat.resultSteps", { count: toolCount })}</span>
        </div>
      ) : null}
    </section>
  );
}
