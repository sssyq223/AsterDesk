import { useTranslation } from "react-i18next";
import type { ExecCallDisplay } from "../lib/tool-presentation";

const STATUS_KEYS: Record<ExecCallDisplay["status"], string> = {
  running: "chat.execCallRunning", ok: "chat.execCallOk", error: "chat.execCallError", cancelled: "chat.execCallCancelled",
};

export function execCallsCopyText(calls: ExecCallDisplay[]): string {
  return JSON.stringify(calls, null, 2);
}

/** Read existing result metadata only; expanding a row never runs tools. */
export function ExecCallDetails({ calls }: { calls: ExecCallDisplay[] }) {
  const { t } = useTranslation();
  return <ol className="exec-call-list">
    {calls.map((call) => <li key={call.id} className="exec-call-item">
      <div className="exec-call-head">
        <span>{call.name}</span>
        <span className={call.status === "error" ? "text-error" : "text-muted"}>{t(STATUS_KEYS[call.status])}</span>
        {call.durationMs !== undefined ? <span className="text-muted">{t("chat.execCallDuration", { ms: call.durationMs })}</span> : null}
      </div>
      {call.startedAt ? <div className="text-muted">{t("chat.execCallStarted", { time: call.startedAt })}</div> : null}
      {call.completedAt ? <div className="text-muted">{t("chat.execCallEnded", { time: call.completedAt })}</div> : null}
      {call.arguments !== undefined ? <pre className="tool-row-content">{JSON.stringify(call.arguments, null, 2)}</pre> : null}
      {call.argumentsChars !== undefined ? <div className="text-muted">{t("chat.execCallArgumentsOmitted", { count: call.argumentsChars })}</div> : null}
      {call.error ? <div className="text-error">{call.error}</div> : null}
    </li>)}
  </ol>;
}
