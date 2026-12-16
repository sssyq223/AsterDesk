import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Monitor, Cloud, Check } from "lucide-react";

import "./assistant-identity.css";

// Renderer preference only. This does not grant task or filesystem authority.
const preferenceEvent = "asterdesk:assistant-environment-preference";
function useEnvironmentPreference(sessionId: string | null | undefined) {
  const key = sessionId ? `asterdesk.assistant.environment.v1.${sessionId}` : null;
  const subscribe = useCallback((notify: () => void) => {
    window.addEventListener(preferenceEvent, notify);
    window.addEventListener("storage", notify);
    return () => { window.removeEventListener(preferenceEvent, notify); window.removeEventListener("storage", notify); };
  }, []);
  const read = useCallback(() => {
    try { return key ? localStorage.getItem(key) === "local" : false; } catch { return false; }
  }, [key]);
  const configured = useSyncExternalStore(subscribe, read, () => false);
  const confirm = () => {
    if (!key) throw Error("助手会话尚未就绪，请稍后重试。");
    localStorage.setItem(key, "local");
    window.dispatchEvent(new Event(preferenceEvent));
  };
  return { configured, confirm };
}

function EnvironmentChoice({ onConfirm, confirmed = false }: { onConfirm: () => void; confirmed?: boolean }) {
  const [error, setError] = useState("");
  return <div className="assistant-environment-choice">
    <div role="radiogroup" aria-label="工作环境">
      <label className="assistant-environment-option is-selected">
        <input type="radio" name="assistant-environment" value="local" checked readOnly />
        <Monitor size={22} aria-hidden="true" />
        <span><strong>这台电脑</strong><small>在当前电脑安排任务，保留本地工作记录</small></span>
        <Check size={18} aria-hidden="true" />
      </label>
      <label className="assistant-environment-option is-unavailable">
        <input type="radio" name="assistant-environment" value="cloud" disabled />
        <Cloud size={22} aria-hidden="true" />
        <span><strong>云电脑</strong><small>暂未接入</small></span>
      </label>
    </div>
    <p className="assistant-environment-note">电脑需要保持开启。每项任务仍会单独确认目录和权限，这不是整台电脑的访问授权。</p>
    {error ? <p role="alert" className="assistant-error">{error}</p> : null}
    <button type="button" className="assistant-environment-confirm" onClick={() => { try { onConfirm(); setError(""); } catch { setError("设置未能保存，请重试；本次操作未授权任何任务。"); } }}>{confirmed ? "保存设置" : "使用这台电脑"}</button>
  </div>;
}

export function AssistantChatIdentity({ sessionId }: { sessionId?: string | null }) {
  const { configured, confirm } = useEnvironmentPreference(sessionId);
  const [dismissedSession, setDismissedSession] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = Boolean(sessionId && !configured && dismissedSession !== sessionId);
  useEffect(() => {
    if (!visible) return;
    const previous = document.activeElement as HTMLElement | null;
    const node = dialog.current;
    node?.showModal();
    return () => { node?.close(); previous?.focus(); };
  }, [visible]);
  if (!visible) return null;
  return createPortal(<dialog ref={dialog} className="assistant-environment-dialog" aria-labelledby="assistant-environment-title" onCancel={e => { e.preventDefault(); setDismissedSession(sessionId ?? null); }}>
    <header><span className="assistant-environment-eyebrow">开始使用个人助手</span><h2 id="assistant-environment-title">在哪里帮你做事？</h2><p>先确认工作环境。之后可在「助手设置 → 工作环境」中维护。</p></header>
    <EnvironmentChoice onConfirm={confirm} />
    <button type="button" className="assistant-environment-later" onClick={() => setDismissedSession(sessionId ?? null)}>稍后设置</button>
  </dialog>, document.body);
}

export function AssistantEnvironmentSettings({ sessionId, embedded = false }: { sessionId?: string | null; embedded?: boolean }) {
  const { configured, confirm } = useEnvironmentPreference(sessionId);
  const [saved, setSaved] = useState(false);
  const content = <>
    {!embedded ? <h3>工作环境</h3> : null}
    {sessionId ? <><EnvironmentChoice confirmed={configured} onConfirm={() => { confirm(); setSaved(true); }} />{saved ? <p role="status">环境设置已保存</p> : null}</> : <p>请先打开个人助手会话，再设置工作环境。</p>}
  </>;
  if (embedded) return <div className="assistant-environment-embedded">{content}</div>;
  return <details className="assistant-environment-settings"><summary>助手设置</summary>{content}</details>;
}

export function AssistantWelcome() {
  return <section className="assistant-chat-welcome" aria-label="助手欢迎消息">
    <p className="assistant-welcome-bubble">你好，我是你的个人助手。</p>
    <p className="assistant-welcome-bubble">想做什么，直接告诉我。我来安排和跟进，需要你决定时再找你。</p>
    <p className="assistant-welcome-bubble">今天先从哪件事开始？</p>
  </section>;
}
