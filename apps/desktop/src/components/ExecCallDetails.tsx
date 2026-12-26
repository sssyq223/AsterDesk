import { useTranslation } from "react-i18next";
import type { ExecCallDisplay } from "../lib/tool-presentation";

const STATUS_KEYS: Record<ExecCallDisplay["status"], string> = {
  running: "chat.execCallRunning", ok: "chat.execCallOk", error: "chat.execCallError", cancelled: "chat.execCallCancelled",
};

export function execCallsCopyText(calls: ExecCallDisplay[]): string {
  return JSON.stringify(calls, null, 2);
}

function targetOf(call: ExecCallDisplay): string {
  const args = call.arguments;
  if (!args || typeof args !== "object") return "";
  const { path, file_path, pattern, query, offset, limit, startLine, endLine } = args as Record<string, unknown>;
  const target = typeof path === "string" ? path : typeof file_path === "string" ? file_path : "";
  const search = pattern ?? query;
  if (typeof search === "string") return [search, target].filter(Boolean).join(" · ");
  if (typeof startLine === "number" && typeof endLine === "number") return target + ":" + startLine + "–" + endLine;
  if (typeof limit === "number" && limit > 0) {
    const first = typeof offset === "number" ? offset + 1 : 1;
    return target + ":" + first + "–" + (first + limit - 1);
  }
  return target;
}

/** Read existing result metadata only; expanding a row never runs tools. */
export function ExecCallDetails({ calls }: { calls: ExecCallDisplay[] }) {
  const { t } = useTranslation();
  return <ol className="exec-call-list">
    {calls.map(call => {
      const target = targetOf(call);
      return <li key={call.id} className="exec-call-item">
        <details>
          <summary className="exec-call-head">
            <span>{call.name}</span>
            <span className="exec-call-target" dir="auto" title={target}>{target}</span>
            <span className={call.status === "error" ? "text-error" : "text-muted"}>{t(STATUS_KEYS[call.status])}</span>
            {call.durationMs !== undefined ? <span className="text-muted">{t("chat.execCallDuration", { ms: call.durationMs })}</span> : null}
          </summary>
          {call.startedAt ? <div className="text-muted">{t("chat.execCallStarted", { time: call.startedAt })}</div> : null}
          {call.completedAt ? <div className="text-muted">{t("chat.execCallEnded", { time: call.completedAt })}</div> : null}
          {call.arguments !== undefined ? <pre className="tool-row-content">{JSON.stringify(call.arguments, null, 2)}</pre> : null}
          {call.argumentsChars !== undefined ? <div className="text-muted">{t("chat.execCallArgumentsOmitted", { count: call.argumentsChars })}</div> : null}
        </details>
        {call.error ? <div className="text-error">{call.error}</div> : null}
      </li>;
    })}
  </ol>;
}
