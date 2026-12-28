import { useEffect, useState } from "react";
import type { RemoteAssistantCommand, RemoteAssistantSettings } from "@asterdesk/shared";
import {
  ASSISTANT_REPLY_STYLE_OPTIONS,
  parseAssistantProfileCard,
  serializeAssistantProfileCard,
  type AssistantProfileCard,
} from "@asterdesk/chat-ui/assistant-profile";

export type AssistantModelOption = {
  providerId: string;
  providerName?: string;
  modelId: string;
  label?: string;
  thinkingLevels?: string[];
};

const THINKING_LABELS: Record<string, string> = {
  off: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "最高",
  omit: "模型默认（不传档位）",
};

const DEFAULT_THINKING_LEVELS = ["off", "low", "medium", "high"];

export function AssistantSettingsView({
  data,
  models,
  execute,
}: {
  data: RemoteAssistantSettings;
  models: readonly AssistantModelOption[];
  execute(input: RemoteAssistantCommand): Promise<boolean>;
}) {
  const [name, setName] = useState(data.assistantName);
  const [card, setCard] = useState<AssistantProfileCard>(() => parseAssistantProfileCard(data.assistantPersona));
  const [timeAwareness, setTimeAwareness] = useState(data.assistantTimeAwareness);
  const [personaSaved, setPersonaSaved] = useState(false);

  const initialModelKey = data.session?.providerId && data.session?.modelId
    ? JSON.stringify([data.session.providerId, data.session.modelId])
    : "";
  const [choice, setChoice] = useState(initialModelKey);
  const [thinking, setThinking] = useState(data.session?.thinkingLevel ?? "off");
  const [permission, setPermission] = useState<"ask" | "accept-edits" | "auto" | "inherit">(
    data.session?.permissionMode ?? "ask",
  );
  const [consent, setConsent] = useState(false);
  const [configSaved, setConfigSaved] = useState(false);

  useEffect(() => {
    setName(data.assistantName);
    setCard(parseAssistantProfileCard(data.assistantPersona));
    setTimeAwareness(data.assistantTimeAwareness);
    const key = data.session?.providerId && data.session?.modelId
      ? JSON.stringify([data.session.providerId, data.session.modelId])
      : "";
    setChoice(key);
    setThinking(data.session?.thinkingLevel ?? "off");
    setPermission(data.session?.permissionMode ?? "ask");
    setConsent(false);
  }, [data]);

  const serializedPersona = serializeAssistantProfileCard(card);
  const personaTooLong = serializedPersona.length > 8000;
  const personaChanged =
    name.trim() !== data.assistantName.trim() ||
    serializedPersona !== data.assistantPersona ||
    timeAwareness !== data.assistantTimeAwareness;

  const modelOptions = models.map((item) => ({
    key: JSON.stringify([item.providerId, item.modelId]),
    ...item,
  }));
  const selectedModel = modelOptions.find((item) => item.key === choice);
  const rawLevels = selectedModel?.thinkingLevels?.length ? selectedModel.thinkingLevels : DEFAULT_THINKING_LEVELS;
  const thinkingOptions = [...new Set([...rawLevels, thinking])];
  const session = data.session;
  const running = Boolean(session?.isRunning);
  const modelChanged = Boolean(session && (choice !== initialModelKey || thinking !== session.thinkingLevel));
  const permissionChanged = Boolean(session && permission !== session.permissionMode);
  const needsConsent = permissionChanged && (permission === "auto" || permission === "inherit");
  const canSaveConfig = Boolean(
    session && !running && (modelChanged || permissionChanged) && (!modelChanged || selectedModel) && (!needsConsent || consent),
  );

  async function savePersona() {
    if (personaTooLong) return;
    setPersonaSaved(false);
    if (await execute({
      action: "savePersona",
      assistantPersona: serializedPersona,
      assistantTimeAwareness: timeAwareness,
      assistantName: name.trim(),
    })) {
      setPersonaSaved(true);
    }
  }

  async function saveConfig() {
    if (!canSaveConfig) return;
    setConfigSaved(false);
    const payload: Extract<RemoteAssistantCommand, { action: "saveConfig" }> = {
      action: "saveConfig",
      ...(modelChanged && selectedModel ? {
        providerId: selectedModel.providerId,
        modelId: selectedModel.modelId,
        thinkingLevel: thinking as Extract<RemoteAssistantCommand, { action: "saveConfig" }>["thinkingLevel"],
      } : {}),
      ...(permissionChanged ? { permissionMode: permission, ...(needsConsent ? { consentAuto: consent } : {}) } : {}),
    };
    if (await execute(payload)) {
      setConsent(false);
      setConfigSaved(true);
    }
  }

  return <>
    <form className="ah-card" onSubmit={(event) => { event.preventDefault(); void savePersona(); }}>
      <h3>角色与性格</h3>
      <p>设定助手的称呼、语气和办事习惯。角色随桌面端保存，与桌面共用。</p>
      <label>助手名字<input maxLength={40} value={name} placeholder="例如：小星（留空显示“个人助手”）" onChange={(e) => { setName(e.target.value); setPersonaSaved(false); }} /></label>
      <label>怎么称呼你<input maxLength={40} value={card.userAddress} placeholder="例如：阿明 / 老板" onChange={(e) => { setCard((prev) => ({ ...prev, userAddress: e.target.value })); setPersonaSaved(false); }} /></label>
      <label>作息时间<input maxLength={120} value={card.schedule} placeholder="例如：工作日 9:30-23:30，晚上 8 点运动" onChange={(e) => { setCard((prev) => ({ ...prev, schedule: e.target.value })); setPersonaSaved(false); }} /></label>
      <div className="ah-field-label">偏好的回复风格</div>
      <div className="ah-mode-toggle" role="group" aria-label="偏好的回复风格">
        {ASSISTANT_REPLY_STYLE_OPTIONS.map((option) => {
          const selected = card.replyStyle === option.id;
          return <button key={option.id} type="button" className={selected ? "ah-chip is-selected" : "ah-chip"} aria-pressed={selected}
            onClick={() => { setCard((prev) => ({ ...prev, replyStyle: selected ? "" : option.id })); setPersonaSaved(false); }}>
            {option.label}
          </button>;
        })}
      </div>
      <label>常用工具规则<input maxLength={300} value={card.toolRules} placeholder="例如：改代码前先确认方案" onChange={(e) => { setCard((prev) => ({ ...prev, toolRules: e.target.value })); setPersonaSaved(false); }} /></label>
      <label>补充角色说明<textarea value={card.customNotes} placeholder="可选：补充背景或回答偏好" onChange={(e) => { setCard((prev) => ({ ...prev, customNotes: e.target.value })); setPersonaSaved(false); }} /></label>
      <label className="ah-check">
        <input type="checkbox" checked={timeAwareness} onChange={(e) => { setTimeAwareness(e.target.checked); setPersonaSaved(false); }} />
        <span>允许助手感知当前日期与时间</span>
      </label>
      {personaTooLong && <p role="alert">角色说明超过 8000 字上限，请精简后再保存。</p>}
      {personaSaved && <p role="status">角色设置已同步到桌面端。</p>}
      <button className="ah-primary" disabled={!personaChanged || personaTooLong}>保存角色设置</button>
    </form>

    <form className="ah-card" onSubmit={(event) => { event.preventDefault(); void saveConfig(); }}>
      <h3>模型与权限</h3>
      {!session ? <p>请先在首页点击“开始对话”，初始化助手后再配置模型与权限。</p> : <>
        {running && <p role="status">助手正在运行，当前已暂时锁定模型与权限设置。</p>}
        <label className="ah-setting-row"><span>助手模型</span><select aria-label="助手模型" value={choice} disabled={running} onChange={(e) => {
          const nextKey = e.target.value;
          setChoice(nextKey);
          const nextModel = modelOptions.find((item) => item.key === nextKey);
          if (nextModel?.thinkingLevels?.length && !nextModel.thinkingLevels.includes(thinking)) {
            setThinking(nextModel.thinkingLevels[0]);
          }
          setConfigSaved(false);
        }}>
          {!selectedModel && <option value={choice}>{session.modelId || "请选择可用模型"}</option>}
          {modelOptions.map((item) => <option key={item.key} value={item.key}>{item.providerName ? `${item.providerName} · ` : ""}{item.label || item.modelId}</option>)}
        </select></label>
        <label className="ah-setting-row"><span>思考档位</span><select aria-label="思考档位" value={thinking} disabled={running || !selectedModel} onChange={(e) => { setThinking(e.target.value); setConfigSaved(false); }}>
          {thinkingOptions.map((level) => <option key={level} value={level}>{THINKING_LABELS[level] ?? level}</option>)}
        </select></label>
        <label className="ah-setting-row"><span>工具执行权限</span><select aria-label="工具执行权限" value={permission} disabled={running} onChange={(e) => {
          setPermission(e.target.value as "ask" | "accept-edits" | "auto" | "inherit");
          setConsent(false);
          setConfigSaved(false);
        }}>
          <option value="ask">每次询问（默认）</option>
          <option value="accept-edits">允许编辑（命令仍可能需要审批）</option>
          <option value="auto">完全访问（工具免逐次审批）</option>
          <option value="inherit">跟随应用默认权限</option>
        </select></label>
        {needsConsent && <label className="ah-check">
          <input type="checkbox" checked={consent} disabled={running} onChange={(e) => setConsent(e.target.checked)} />
          <span>我理解：完全访问（含应用默认）可执行本机命令和文件操作，不逐次询问；任务目录不是安全沙箱。</span>
        </label>}
        <p>保存后用于个人助手及后续新建工作会话，不修改已有工作会话。</p>
        {configSaved && <p role="status">模型与权限已保存并同步到桌面端。</p>}
        <button className="ah-primary" disabled={!canSaveConfig}>保存模型与权限</button>
      </>}
    </form>
  </>;
}
