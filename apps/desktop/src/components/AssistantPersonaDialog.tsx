import { useEffect, useRef, useState } from "react";
import { CentralDialog } from "./CentralDialog";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { Button, Textarea } from "./ui";
import "./assistant-persona.css";
import { AssistantPermissionSettings } from "./AssistantPermissionSettings";

export function AssistantPersonaDialog({ onClose }: { onClose: () => void }) {
  useBlockingOverlay();
  const dialog = useRef<HTMLElement>(null);
  const saving = useRef(false);
  const [value, setValue] = useState("");
  const [timeAwareness, setTimeAwareness] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    void api.getSettings().then(settings => {
      if (!cancelled) { setValue(settings.assistantPersona ?? ""); setTimeAwareness(settings.assistantTimeAwareness === true); setLoaded(true); }
    }).catch(cause => { if (!cancelled) setError(String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; if (previous?.isConnected) previous.focus(); };
  }, []);
  const close = () => { if (!saving.current) onClose(); };
  const save = async () => {
    if (saving.current || !loaded || value.length > 8000) return;
    saving.current = true; setBusy(true); setError("");
    try {
      await api.setAssistantPersona(value.trim(), timeAwareness);
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { saving.current = false; setBusy(false); }
  };
  return <CentralDialog onClose={close}>
    <section ref={dialog} className="dialog assistant-persona-dialog" role="dialog" aria-modal="true" aria-label="助理设置" tabIndex={-1}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const controls = dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled)");
          if (!controls?.length) { event.preventDefault(); return; }
          const first = controls[0], last = controls[controls.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
        }
      }}>
      <h2>助理设置</h2>
      <p>设定助理的称呼、语气、背景和办事习惯。角色随本机资料保存，不随模型切换而改变。</p>
      <label htmlFor="assistant-persona-text">角色描述</label>
      <Textarea id="assistant-persona-text" rows={10} maxLength={8000} value={value} disabled={loading || busy || !loaded}
        aria-describedby="assistant-persona-help" onChange={event => setValue(event.target.value)}
        placeholder="例如：你叫小星，是我的私人助理。用自然、简短的中文交流；先给结论，只有必要时才展开细节。" />
      <div className="assistant-persona-count">{value.length} / 8000</div>
      <p id="assistant-persona-help">留空使用默认角色：私人助理、协调任务、简短回复。保存后从下一条请求起生效，不中断当前任务。角色描述不能改变工具权限、任务确认或记忆访问范围。</p>
      <label className="assistant-time-setting">
        <input type="checkbox" role="switch" checked={timeAwareness} disabled={loading || busy || !loaded} aria-describedby="assistant-time-help"
          onChange={event => setTimeAwareness(event.target.checked)} />
        <span>时间感知</span>
      </label>
      <p id="assistant-time-help">开启后，每轮请求附上运行设备的当前时间、星期和时区。默认关闭；这不是定时任务开关，不会自动创建提醒，也不影响已登记的定时任务。</p>
      <AssistantPermissionSettings busy={busy} isBusy={() => saving.current} onBusyChange={value => { saving.current = value; setBusy(value); }} />
      {error && <p role="alert">{error}</p>}
      <div className="assistant-persona-actions">
        <Button variant="ghost" disabled={loading || busy || !loaded} onClick={() => setValue("")}>恢复默认角色</Button>
        <span />
        <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
        <Button disabled={loading || busy || !loaded || value.length > 8000} onClick={() => void save()}>{busy ? "保存中…" : "保存"}</Button>
      </div>
    </section>
  </CentralDialog>;
}
