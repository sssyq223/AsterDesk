import { useEffect, useRef, useState } from "react";
import { initialThinkingLevelForBinding, sessionThinkingMenuLevels, type ProviderPublic, type SessionSummary, type SessionThinkingLevel } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { AssistantPermissionSettings } from "./AssistantPermissionSettings";

type PermissionMode = SessionSummary["permissionMode"];

/** One explicit configuration write for the dedicated assistant, never its workers. */
export function AssistantModelSettings({ busy, onBusyChange, isBusy, onReadyChange, onSaved }: {
  busy: boolean; onBusyChange: (value: boolean) => void; isBusy: () => boolean;
  onReadyChange: (ready: boolean) => void; onSaved: () => void;
}) {
  const [source, setSource] = useState<SessionSummary>();
  const [providers, setProviders] = useState<ProviderPublic[]>([]);
  const [choice, setChoice] = useState("");
  const [thinking, setThinking] = useState<SessionThinkingLevel>("off");
  const [permission, setPermission] = useState<PermissionMode>("ask");
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const baseline = useRef({ choice: "", thinking: "off" as SessionThinkingLevel });
  const saving = useRef(false);
  const mounted = useRef(false);
  const running = useAppStore(state => source ? Boolean(state.runningSessions[source.id] || state.agentStatuses[source.id]?.isRunning) : false);
  const options = providers.filter(p => p.enabled).flatMap(p => p.models.map(m => ({ key: JSON.stringify([p.id,m.id]), provider:p, model:m })));
  const selected = options.find(item => item.key === choice);
  const levels = sessionThinkingMenuLevels(selected?.model.thinkingLevels);
  const availableLevels = [...new Set<SessionThinkingLevel>([...levels, thinking])];
  useEffect(() => {
    let cancelled = false;
    mounted.current = true; setLoading(true); setError(""); setSource(undefined);
    void (async () => {
      const identity = await api.assistantOpen();
      const [detail, catalog, settings] = await Promise.all([api.getSession(identity.sessionId, { messageLimit: 1, contentLimit: 1 }), api.listProviders(), api.getSettings()]);
      if (!detail.session) throw Error("找不到助手会话");
      if (cancelled) return;
      const session = detail.session;
      const providerId = session.providerId ?? settings.defaultProviderId;
      const modelId = session.modelId ?? settings.defaultModelId;
      const binding = catalog.providers.find(p => p.id === providerId)?.models.find(m => m.id === modelId);
      const initialChoice = JSON.stringify([providerId, modelId]);
      const initialThinking = session.modelId ? session.thinkingLevel : initialThinkingLevelForBinding(binding);
      baseline.current = { choice: initialChoice, thinking: initialThinking };
      setSource(session); setProviders(catalog.providers); setChoice(initialChoice); setThinking(initialThinking);
      setPermission(session.permissionMode); setConsent(false);
    })().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; mounted.current = false; };
  }, [reload]);
  const modelChanged = !!source && (choice !== baseline.current.choice || thinking !== baseline.current.thinking);
  const permissionChanged = !!source && permission !== source.permissionMode;
  const needsConsent = permissionChanged && (permission === "auto" || permission === "inherit");
  const ready = !!source && !loading && !busy && !running && (modelChanged || permissionChanged)
    && (!modelChanged || !!selected) && (!needsConsent || consent);
  useEffect(() => { onReadyChange(ready); }, [ready, onReadyChange]);
  const apply = async () => {
    if (!ready || !source || isBusy() || saving.current || running) return;
    saving.current = true; onBusyChange(true); setError("");
    try {
      const latest = await api.getSession(source.id, { messageLimit: 1, contentLimit: 1 });
      if (!latest.session) throw Error("找不到助手会话");
      const result = await api.configureSession(source.id, {
        mode: latest.session.mode,
        ...(modelChanged && selected ? { providerId: selected.provider.id, modelId: selected.model.id, thinkingLevel: thinking } : {}),
        ...(permissionChanged ? { permissionMode: permission } : {}),
      });
      if (mounted.current) {
        setSource(result.session); baseline.current = { choice, thinking }; setConsent(false);
        onSaved();
      }
      // Configuration is already committed; a sidebar refresh failure must not imply a failed save.
      void useAppStore.getState().refreshSessions().catch(() => {});
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { saving.current = false; onBusyChange(false); }
  };
  return <form id="assistant-configuration-form" className="assistant-permission-settings assistant-configuration-form"
    aria-label="模型与权限设置" onSubmit={event => { event.preventDefault(); void apply(); }}>
    {running && <p className="assistant-settings-running-banner" role="status">助手正在运行，当前设置已暂时锁定；请等待回复结束或停止当前任务后再调整模型与权限。</p>}
    <div className="assistant-model-fields">
      <label htmlFor="assistant-model">助手模型
        <select id="assistant-model" value={choice} disabled={loading || busy || running || !source} onChange={event => {
          setChoice(event.target.value);
          setThinking(initialThinkingLevelForBinding(options.find(item => item.key === event.target.value)?.model));
        }}>
          {!selected && <option value={choice}>请选择可用模型</option>}
          {options.map(item => <option key={item.key} value={item.key}>{item.provider.name} · {item.model.alias || item.model.id}</option>)}
        </select>
      </label>
      <label htmlFor="assistant-thinking">思考档位
        <select id="assistant-thinking" value={thinking} disabled={loading || busy || running || !selected} onChange={event => setThinking(event.target.value as SessionThinkingLevel)}>
          {availableLevels.map(level => <option key={level} value={level}>{({off:"关闭",minimal:"最低",low:"低",medium:"中",high:"高",xhigh:"最高",omit:"模型默认（不传档位）"} as Record<string,string>)[level] ?? level}</option>)}
        </select>
      </label>
    </div>
    <AssistantPermissionSettings value={permission} consent={consent} needsConsent={needsConsent}
      disabled={loading || busy || running || !source} onChange={value => { setPermission(value); setConsent(false); }} onConsentChange={setConsent} />
    <p className="assistant-settings-note">保存后用于助手及后续新建工作会话；不会修改已有工作会话、扩大已有任务授权或自动重试。模型不随全局默认设置变化。</p>
    {error && <p role="alert">{error}</p>}
    {!source && !loading && <button type="button" className="assistant-settings-retry" disabled={busy} onClick={() => setReload(value => value + 1)}>重新读取设置</button>}
  </form>;
}
