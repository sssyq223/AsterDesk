import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SpeechReplyCard } from "../features/settings/speech-reply-card";
import { CentralDialog } from "./CentralDialog";
import { api } from "../lib/api";
import { playAssistantChime, useAssistantSoundEnabled } from "../lib/assistant-chime";
import {
  ASSISTANT_REPLY_STYLE_OPTIONS,
  emptyAssistantProfileCard,
  parseAssistantProfileCard,
  serializeAssistantProfileCard,
  type AssistantProfileCard,
} from "../lib/assistant-profile-card";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useAppStore } from "../stores/app-store";
import { Button, Textarea } from "./ui";
import "./assistant-persona.css";
import { AssistantModelSettings } from "./AssistantModelSettings";
import { AssistantEnvironmentSettings } from "./AssistantChatIdentity";

import { UserRound, Layers, Monitor, AudioLines, MessageCircle, AlignLeft, Heart, Code } from "lucide-react";
import { AssistantWakePanel } from "./AssistantWakePanel";

const styleIcons = { direct: AlignLeft, warm: Heart, technical: Code };
const tabIcons = { role: UserRound, model: Layers, environment: Monitor, voice: AudioLines, wake: MessageCircle };
const settingsTabs = [
  ["role", "角色"],
  ["model", "模型与权限"],
  ["environment", "工作环境"],
  ["voice", "settings.assistantVoiceTitle"],
  ["wake", "assistantWake.title"],
] as const;
type SettingsTab = (typeof settingsTabs)[number][0];

export function AssistantPersonaDialog({ onClose, sessionId, initialTab = "role" }: { sessionId?: string; onClose: () => void; initialTab?: SettingsTab }) {
  const { t } = useTranslation();
  useBlockingOverlay();
  const dialog = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const saving = useRef(false);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(() => { body.current?.scrollTo(0, 0); }, [tab]);
  const [configurationReady, setConfigurationReady] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string | null>(null);
  const [profileCard, setProfileCard] = useState<AssistantProfileCard>(emptyAssistantProfileCard);
  const [name, setName] = useState("");
  const [timeAwareness, setTimeAwareness] = useState(false);
  const [soundEnabled, setSoundEnabled] = useAssistantSoundEnabled();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const serializedPersona = serializeAssistantProfileCard(profileCard);
  useEffect(() => {
    let cancelled = false;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    void api.getSettings().then(settings => {
      if (!cancelled) {
        setProfileCard(parseAssistantProfileCard(settings.assistantPersona ?? ""));
        setName(settings.assistantName ?? "");
        setTimeAwareness(settings.assistantTimeAwareness === true);
        setLoaded(true);
      }
    }).catch(cause => { if (!cancelled) setError(String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    void api.assistantSnapshot().then(snapshot => {
      if (!cancelled) setAssistantSessionId(snapshot.primarySessionId ?? snapshot.sessions.at(-1)?.sessionId ?? null);
    }).catch(() => {});
    return () => { cancelled = true; if (previous?.isConnected) previous.focus(); };
  }, []);
  const wakeSession = sessionId ?? assistantSessionId;
  const tabs = settingsTabs.filter(([id]) => id !== "wake" || wakeSession);
  const title = (id: SettingsTab, label: string) => id === "voice" || id === "wake" ? t(label) : label;
  const close = () => { if (!saving.current) onClose(); };
  const save = async () => {
    if (saving.current || !loaded || serializedPersona.length > 8000) return;
    saving.current = true; setBusy(true); setError("");
    try {
      await api.setAssistantPersona(serializedPersona, timeAwareness, name.trim());
      const refreshed = await api.getSettings().catch(() => null);
      if (refreshed) useAppStore.setState({ settings: refreshed });
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { saving.current = false; setBusy(false); }
  };
  return <CentralDialog onClose={close}>
    <section ref={dialog} className="dialog assistant-persona-dialog assistant-settings-shell" role="dialog" aria-modal="true" aria-label="助手设置" tabIndex={-1}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), summary") ?? []).filter(node => node.getClientRects().length > 0 && node.tabIndex !== -1);
          if (!controls?.length) { event.preventDefault(); return; }
          const first = controls[0], last = controls[controls.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first.focus(); }
        }
      }}>
      <div className="assistant-settings-rail">
      <h2>{t("assistantNaturalFollowUps.settings")}</h2>
      <select className="assistant-settings-picker" aria-label={t("assistantNaturalFollowUps.settings")}
        value={tab} disabled={busy} onChange={event => {
          const next = tabs.find(([id]) => id === event.target.value);
          if (next) setTab(next[0]);
        }}>
        {tabs.map(([id, label]) => <option key={id} value={id}>{title(id, label)}</option>)}
      </select>
      <div className="assistant-settings-tabs" role="tablist" aria-orientation="vertical" aria-label="助手设置分类">
        {tabs.map(([id, label]) => {
          const Icon = tabIcons[id];
          return (
          <button key={id} type="button" role="tab" id={`assistant-tab-${id}`} aria-selected={tab === id}
            aria-controls={`assistant-panel-${id}`} tabIndex={tab === id ? 0 : -1} disabled={busy}
            onKeyDown={event => {
              const ids = tabs.map(([tabId]) => tabId);
              const index = ids.indexOf(tab);
              const next = (event.key === "ArrowRight" || event.key === "ArrowDown") ? ids[(index + 1) % ids.length] : (event.key === "ArrowLeft" || event.key === "ArrowUp") ? ids[(index + ids.length - 1) % ids.length] : event.key === "Home" ? ids[0] : event.key === "End" ? ids[ids.length - 1] : undefined;
              if (next) { event.preventDefault(); setTab(next); document.getElementById(`assistant-tab-${next}`)?.focus(); }
            }} onClick={() => setTab(id)}><Icon size={16} aria-hidden="true" />{title(id, label)}</button>);
        })}
      </div>
      </div>
      <div className="assistant-settings-content">
      <h2>{tabs.map(([id, label]) => id === tab ? title(id, label) : null)}</h2>
      <div className="assistant-settings-body" ref={body}>
      <section role="tabpanel" id="assistant-panel-role" aria-labelledby="assistant-tab-role" hidden={tab !== 'role'}>
      <p>设定助手的称呼、语气和办事习惯。角色随本机保存，不随模型切换改变。</p>
      <div className="assistant-profile-card" role="group" aria-label="关于我与助手性格">
        <div className="assistant-profile-card-head">
          <h3>关于我 &amp; 助手性格</h3>
          <span>比碎片记忆更稳，每轮对话生效</span>
        </div>
        <div className="assistant-profile-grid">
          <label className="assistant-profile-field">
            <span>助手名称</span>
            <input id="assistant-name" className="assistant-name-input" maxLength={40} value={name} placeholder="个人助手" disabled={loading || busy || !loaded}
              aria-describedby="assistant-name-help" onChange={event => setName(event.target.value)} />
          </label>
          <label className="assistant-profile-field">
            <span>怎么称呼你</span>
            <input
              id="assistant-user-address"
              className="assistant-name-input"
              maxLength={40}
              value={profileCard.userAddress}
              placeholder="例如：阿明 / 老板（留空默认）"
              disabled={loading || busy || !loaded}
              onChange={event => setProfileCard(prev => ({ ...prev, userAddress: event.target.value }))}
            />
          </label>
        </div>
        <p id="assistant-name-help">用于提醒与进展汇报通知；留空显示“个人助手”。不会自动改写角色描述。</p>
        <div className="assistant-profile-field">
          <span>偏好的回复风格</span>
          <div className="assistant-style-pills" role="group" aria-label="偏好的回复风格">
            {ASSISTANT_REPLY_STYLE_OPTIONS.map(option => {
              const StyleIcon = styleIcons[option.id];
              const selected = profileCard.replyStyle === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  className="assistant-style-pill"
                  data-selected={selected ? "true" : "false"}
                  aria-pressed={selected}
                  disabled={loading || busy || !loaded}
                  title={option.description}
                  onClick={() =>
                    setProfileCard(prev => ({
                      ...prev,
                      replyStyle: prev.replyStyle === option.id ? "" : option.id,
                    }))
                  }
                >
                  <StyleIcon size={16} aria-hidden="true" />
                  <strong>{option.label}</strong>
                  <small>{option.description}</small>
                </button>
              );
            })}
          </div>
        </div>
        {profileCard.replyStyle && <p className="assistant-style-example" aria-live="polite">
          {t(`assistantPreferences.${profileCard.replyStyle}`)}
        </p>}
      </div>
      <label htmlFor="assistant-persona-text">补充角色描述</label>
      <Textarea id="assistant-persona-text" rows={3} maxLength={7000} value={profileCard.customNotes} disabled={loading || busy || !loaded}
        aria-describedby="assistant-persona-help" onChange={event => setProfileCard(prev => ({ ...prev, customNotes: event.target.value }))}
        placeholder="例如：你叫小星，是我的个人助手。用自然、友善的中文交流；简单事简短回复，复杂方案和结论讲清楚依据和取舍。" />
      <div className="assistant-persona-count">{serializedPersona.length} / 8000</div>
      <p id="assistant-persona-help">留空使用默认角色：个人助手、主动推进并把关结果、沟通自然清晰。保存后从下一条请求起生效，不中断当前任务。角色描述不能改变工具权限、任务确认或记忆访问范围。</p>
      <details className="assistant-preferences">
        <summary>{t("assistantPreferences.routine")}</summary>
          <label className="assistant-profile-field">
            <span>作息时间</span>
            <input
              id="assistant-user-schedule"
              className="assistant-name-input"
              maxLength={120}
              value={profileCard.schedule}
              placeholder="例如：工作日 9:30-23:30，晚上 8 点运动"
              disabled={loading || busy || !loaded}
              onChange={event => setProfileCard(prev => ({ ...prev, schedule: event.target.value }))}
            />
          </label>
        <label className="assistant-profile-field">
          <span>常用工具规则</span>
          <input
            id="assistant-tool-rules"
            className="assistant-name-input"
            maxLength={300}
            value={profileCard.toolRules}
            placeholder="例如：CUA 只走后台不加 --allow-input；外部操作前先确认"
            disabled={loading || busy || !loaded}
            onChange={event => setProfileCard(prev => ({ ...prev, toolRules: event.target.value }))}
          />
        </label>
      </details>
      <details className="assistant-preferences">
        <summary>{t("assistantPreferences.time")}</summary>
      <label className="assistant-time-setting">
        <input type="checkbox" role="switch" checked={timeAwareness} disabled={loading || busy || !loaded} aria-describedby="assistant-time-help"
          onChange={event => setTimeAwareness(event.target.checked)} />
        <span>时间感知</span>
      </label>
      <p id="assistant-time-help">开启后，每轮请求附上运行设备的当前时间、星期和时区。默认关闭；这不是定时任务开关，不会自动创建提醒，也不影响已登记的定时任务。</p>
      <div className="assistant-sound-setting-row">
        <label className="assistant-time-setting">
          <input type="checkbox" role="switch" checked={soundEnabled} aria-describedby="assistant-sound-help"
            onChange={event => setSoundEnabled(event.target.checked)} />
          <span>轻提示音</span>
        </label>
        <Button variant="ghost" disabled={!soundEnabled} onClick={() => playAssistantChime("reply", { force: true })}>试听</Button>
      </div>
      <p id="assistant-sound-help">切在别的会话或窗口未聚焦时，助手回复、派工卡审批或提醒到点播放柔和提示音。仅保存在本机，随时可关。</p>
      </details>
      </section>
      <section role="tabpanel" id="assistant-panel-model" aria-labelledby="assistant-tab-model" hidden={tab !== 'model'}>
      <AssistantModelSettings busy={busy} isBusy={() => saving.current} onBusyChange={value => { saving.current = value; setBusy(value); }}
        onReadyChange={setConfigurationReady} onSaved={onClose} />
      </section>
      <section role="tabpanel" id="assistant-panel-environment" aria-labelledby="assistant-tab-environment" hidden={tab !== 'environment'}>
      <AssistantEnvironmentSettings key={assistantSessionId ?? "none"} sessionId={assistantSessionId} embedded />
      </section>
      <section role="tabpanel" id="assistant-panel-voice" aria-labelledby="assistant-tab-voice" hidden={tab !== 'voice'}>
        {tab === "voice" && <SpeechReplyCard onBusyChange={value => { saving.current = value; setBusy(value); }} />}
      </section>
      <section role="tabpanel" id="assistant-panel-wake" aria-labelledby="assistant-tab-wake" hidden={tab !== "wake"}>
        {tab === "wake" && wakeSession && <AssistantWakePanel key={wakeSession} sessionId={wakeSession} />}
      </section>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="assistant-persona-actions">
        <Button hidden={tab !== "role"} variant="ghost" disabled={loading || busy || !loaded} onClick={() => setProfileCard(emptyAssistantProfileCard())}>恢复默认角色</Button>
        <span />
        <Button variant="ghost" disabled={busy} onClick={close}>{tab === "voice" ? t("settings.voiceDone") : tab === "environment" || tab === "wake" ? t("common.close") : "取消"}</Button>
        {tab === "role" ? <Button disabled={loading || busy || !loaded || serializedPersona.length > 8000} onClick={() => void save()}>{busy ? "保存中…" : "保存"}</Button>
          : tab === "model" ? <Button type="submit" form="assistant-configuration-form" disabled={busy || !configurationReady}>{busy ? "保存中…" : "保存"}</Button>
          : null}
      </div>
      </div>
    </section>
  </CentralDialog>;
}
