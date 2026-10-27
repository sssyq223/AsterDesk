import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { Button } from "./ui";

type PermissionMode = SessionSummary["permissionMode"];

/** Explicit desktop user action only. Never changes worker sessions or existing grants. */
export function AssistantPermissionSettings({ busy, onBusyChange, isBusy = () => false }: {
  busy: boolean; onBusyChange: (busy: boolean) => void; isBusy?: () => boolean;
}) {
  const [source, setSource] = useState<Pick<SessionSummary, "id" | "mode" | "permissionMode">>();
  const [choice, setChoice] = useState<PermissionMode>("ask");
  const [consent, setConsent] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    setLoading(true); setError(""); setSource(undefined); setConsent(false);
    void (async () => {
      // Resolve the dedicated assistant, not whichever project chat is selected.
      const assistant = await api.assistantOpen();
      const { session } = await api.getSession(assistant.sessionId, { messageLimit: 1, contentLimit: 1 });
      if (!session) throw new Error("助理会话不可用，请重新读取。");
      if (!disposed) {
        setSource({ id: session.id, mode: session.mode, permissionMode: session.permissionMode });
        setChoice(session.permissionMode);
      }
    })().catch(cause => { if (!disposed) setError(String(cause)); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; mounted.current = false; };
  }, [reload]);
  const changed = !!source && choice !== source.permissionMode;
  const needsConsent = choice === "auto" || choice === "inherit";
  const apply = async () => {
    if (busy || isBusy() || inFlight.current || loading || !source || !changed || (needsConsent && !consent)) return;
    inFlight.current = true; onBusyChange(true); setError(""); setSaved(false);
    try {
      const { session } = await api.configureSession(source.id, { mode: source.mode, permissionMode: choice });
      if (mounted.current) {
        setSource({ id: session.id, mode: session.mode, permissionMode: session.permissionMode });
        setChoice(session.permissionMode); setConsent(false); setSaved(true);
      }
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; onBusyChange(false); }
  };
  return <section className="assistant-permission-settings" aria-label="工具执行权限">
    <h3>工具执行权限</h3>
    <label htmlFor="assistant-permission-mode">助理及后续新建工作会话的权限</label>
    <select id="assistant-permission-mode" value={choice} disabled={busy || loading || !source} onChange={event => {
      setChoice(event.target.value as PermissionMode); setConsent(false); setSaved(false);
    }}>
      <option value="ask">每次询问（默认）</option>
      <option value="accept-edits">允许编辑（命令仍可能需要审批）</option>
      <option value="auto">完全访问（工具免逐次审批）</option>
      <option value="inherit">跟随应用默认权限</option>
    </select>
    <p>每次询问：Bash 等工具需要在工作会话中批准；确认派工不等于批准所有命令。想让已交办任务无人值守执行，可由你选择完全访问。</p>
    {changed && needsConsent && <label className="assistant-permission-consent"><input type="checkbox" checked={consent} disabled={busy}
      onChange={event => setConsent(event.target.checked)} />我理解：完全访问（或应用默认设为完全访问）允许执行本机命令和文件操作，不逐次询问；任务目录不是操作系统沙箱。</label>}
    <p>仅点击下方按钮才应用权限。不会修改已有工作会话、扩大已有任务授权或自动重试；之后新确认的任务才使用新权限上限。角色描述不能授予权限。</p>
    {error && <p role="alert">{error}</p>}
    {saved && <p role="status">执行权限已保存；已有任务未变更，请对后续任务重新确认派工。</p>}
    {!source && !loading && <Button disabled={busy} onClick={() => setReload(value => value + 1)}>重新读取权限</Button>}
    <Button disabled={busy || loading || !changed || (needsConsent && !consent)} onClick={() => void apply()}>{loading ? "正在读取权限…" : "应用执行权限"}</Button>
  </section>;
}
