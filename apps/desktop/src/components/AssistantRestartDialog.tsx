import { useEffect, useRef, useState } from "react";
import { CentralDialog } from "./CentralDialog";
import { Button } from "./ui";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { createAssistantRestartAttempt } from "../lib/assistant-restart";
import "./assistant-persona.css";

export function AssistantRestartDialog({ onClose, beginOperation, endOperation, onRestarted }: {
  onClose(): void; beginOperation(): boolean; endOperation(): void; onRestarted(sessionId: string): void;
}) {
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
      setError((current.committed ? "助理已重置，但界面刷新未完成。重试只刷新界面，不会再次清空。\n" : "请先处理未结束任务、运行或排队中的助理对话及协作，再重试。\n") + (cause instanceof Error ? cause.message : String(cause)));
    } finally { running.current = false; setBusy(false); endOperation(); }
  };
  return <CentralDialog onClose={close}>
    <section ref={dialog} className="dialog assistant-persona-dialog" role="alertdialog" aria-modal="true" aria-labelledby="assistant-restart-title" aria-describedby="assistant-restart-description" tabIndex={-1}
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
      <h2 id="assistant-restart-title">重启助理？</h2>
      <div id="assistant-restart-description">
        <p>这是专门重置个人助手，不是重启应用。确认后无法在界面撤销。</p>
        <p><strong>将清除：</strong>助理聊天记录、任务台账、提案与汇报、助理会话登记和关联索引、角色与时间感知设置、助理模型与权限设置。</p>
        <p><strong>将保留：</strong>项目文件及项目登记、普通工作会话、共享的每日记忆与长期记忆、其他共享设置。</p>
        <p>将新建无项目绑定的助理，模型和提供商未设置，权限恢复为每次询问，角色与时间感知恢复默认。请先完成或取消未结束任务，并等待助理对话和双向协作结束；不会替你中断工作。</p>
        <p>本机助理目录会保留重启恢复记录和任务备份。若请求中断，后台会按同一请求继续；关闭此窗口不撤销已确认的重启。</p>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="assistant-persona-actions" style={{ justifyContent: "flex-end" }}>
        <Button variant="ghost" disabled={busy} onClick={close}>{error ? "关闭" : "取消"}</Button>
        <Button disabled={busy} onClick={() => void confirm()}>{busy ? "正在处理…" : attempt.current?.committed ? "重试刷新界面" : error ? "重试同一次重启" : "确认重启助理"}</Button>
      </div>
    </section>
  </CentralDialog>;
}
