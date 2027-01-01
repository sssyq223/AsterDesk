import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { CentralDialog } from "./CentralDialog";
import { Button } from "./ui";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { createAssistantRestartAttempt } from "../lib/assistant-restart";
import "./assistant-persona.css";

export function AssistantRestartDialog({ onClose, beginOperation, endOperation, onRestarted }: {
  onClose(): void; beginOperation(): boolean; endOperation(): void; onRestarted(sessionId: string): void;
}) {
  const { t } = useTranslation();
  useBlockingOverlay();
  const dialog = useRef<HTMLElement>(null);
  const attempt = useRef<ReturnType<typeof createAssistantRestartAttempt> | null>(null);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  const close = () => { if (!running.current) onClose(); };
  const confirm = async () => {
    if (running.current || !beginOperation()) return;
    running.current = true; setBusy(true); setError("");
    const current = attempt.current ??= createAssistantRestartAttempt();
    try {
      const result = await current.run();
      onRestarted(result.sessionId); onClose();
    } catch (cause) {
      setError((current.committed ? "助手已重置，但界面刷新未完成。重试只刷新界面，不会再次清空。\n" : "请先处理未结束任务、运行或排队中的助手对话及协作，再重试。\n") + (cause instanceof Error ? cause.message : String(cause)));
    } finally { running.current = false; setBusy(false); endOperation(); }
  };
  return <CentralDialog onClose={close}>
    <section ref={dialog} className="dialog assistant-persona-dialog assistant-restart-dialog" role="alertdialog" aria-modal="true" aria-labelledby="assistant-restart-title" aria-describedby="assistant-restart-description" tabIndex={-1}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const controls = dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
          if (!controls?.length) { event.preventDefault(); return; }
          const first = controls[0], last = controls[controls.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
        }
      }}>
      <h2 id="assistant-restart-title">{t("assistantRestart.title")}</h2>
      <div id="assistant-restart-description">
        <p className="assistant-restart-warning">{t("assistantRestart.scope")}<strong>{t("assistantRestart.irreversible")}</strong></p>
        <div className="assistant-restart-scope">
          <section><h3>{t("assistantRestart.clear")}</h3><ul>
            <li>{t("assistantRestart.history")}</li>
            <li>{t("assistantRestart.index")}</li>
            <li>{t("assistantRestart.persona")}</li>
          </ul></section>
          <section><h3>{t("assistantRestart.keep")}</h3><ul>
            <li>{t("assistantRestart.projects")}</li>
            <li>{t("assistantRestart.memory")}</li>
            <li>{t("assistantRestart.shared")}</li>
          </ul></section>
        </div>
        <p>{t("assistantRestart.defaults")}</p>
        <p><strong>{t("assistantRestart.finish")}</strong>{t("assistantRestart.wait")}</p>
        <p className="assistant-restart-recovery">{t("assistantRestart.recovery")}</p>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="assistant-persona-actions" style={{ justifyContent: "flex-end" }}>
        <Button variant="ghost" disabled={busy} onClick={close}>{error ? "关闭" : "取消"}</Button>
        <Button disabled={busy} onClick={() => void confirm()}>{busy ? "正在处理…" : attempt.current?.committed ? "重试刷新界面" : error ? "重试同一次重启" : "确认重启助手"}</Button>
      </div>
    </section>
  </CentralDialog>;
}
