import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAppStore } from "../stores/app-store";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { Button } from "./ui";

function withdrawalBlockReason(messages: ReturnType<typeof useAppStore.getState>["messages"], messageId: string): string {
  const index = messages.findIndex(message => message.id === messageId);
  if (index < 0) return "消息已变化，请关闭后重试。";
  if (messages[index].attachments?.length) return "这轮问答包含附件，暂不支持撤回。";
  if (messages.slice(index).some(message => message.sessionMessage)) return "这轮问答包含协作回执，暂不支持撤回。协作记录和已派出的任务会保留；你可以关闭窗口后继续提问。";
  return "";
}

type Target = { sessionId: string; messageId: string; tailId: string | undefined };

export function useAssistantWithdrawal(sessionId: string | null | undefined) {
  const [target, setTarget] = useState<Target | null>(null);
  const request = () => {
    const state = useAppStore.getState();
    if (!sessionId || state.activeSessionId !== sessionId || state.isRunning || state.runningSessions[sessionId]) return;
    const message = state.messages.findLast(item => item.role === "user" && !item.sessionMessage);
    if (message) setTarget({ sessionId, messageId: message.id, tailId: state.messages.at(-1)?.id });
  };
  return { request, dialog: target ? <AssistantWithdrawalDialog target={target} onClose={() => setTarget(null)} /> : null };
}

function AssistantWithdrawalDialog({ target, onClose }: { target: Target; onClose: () => void }) {
  useBlockingOverlay();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useAppStore(s => s.activeSessionId);
  const blockedReason = useAppStore(s => withdrawalBlockReason(s.messages, target.messageId));
  const running = useAppStore(s => s.isRunning || !!s.runningSessions[target.sessionId]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  useEffect(() => { if (active !== target.sessionId && !inFlight.current) onClose(); }, [active, target.sessionId, onClose]);
  const close = () => { if (!inFlight.current) onClose(); };
  const confirm = async () => {
    if (inFlight.current || error) return;
    const state = useAppStore.getState();
    const reason = withdrawalBlockReason(state.messages, target.messageId);
    if (reason) { setError(reason); return; }
    if (state.activeSessionId !== target.sessionId || state.isRunning || state.runningSessions[target.sessionId] ||
        state.messages.findLast(item => item.role === "user")?.id !== target.messageId || state.messages.at(-1)?.id !== target.tailId) {
      setError("对话状态已变化，请取消后重新选择撤回。");
      return;
    }
    inFlight.current = true; setBusy(true); setError("");
    try { await state.withdrawAssistantRound(target.messageId); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return createPortal(<div className="overlay" onClick={close} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
    <section ref={ref} className="dialog session-rename-dialog" role="alertdialog" aria-modal="true" aria-labelledby={id + "-title"} aria-describedby={blockedReason || error ? id + "-notice" : id + "-description"} tabIndex={-1}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const buttons = ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
          if (!buttons?.length) { event.preventDefault(); return; }
          const first = buttons[0], last = buttons[buttons.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }}>
      <h2 id={id + "-title"} className="session-rename-dialog-title">{blockedReason ? "暂时无法撤回" : "撤回最近一轮？"}</h2>
      {/* A blocked dialog explains why in the notice below; the withdrawal
       * description would otherwise promise an action this state cannot take. */}
      {blockedReason || error ? null : <p id={id + "-description"} className="session-rename-dialog-description">移除最近一次提问及其后的回复。不会撤销任务、文件操作或已保存的记忆。撤回后可以重新提问。</p>}
      {blockedReason || error ? <p id={id + "-notice"} className="session-rename-dialog-notice" role="alert">{blockedReason || error}</p> : null}
      <div className="session-rename-dialog-actions">
        <Button variant="ghost" disabled={busy} onClick={close}>{blockedReason || error ? "关闭" : "取消"}</Button>
        {!blockedReason && !error && <Button disabled={busy || running} onClick={() => void confirm()}>{busy ? "正在撤回…" : "撤回最近一轮"}</Button>}
      </div>
    </section>
  </div>, document.body);
}
