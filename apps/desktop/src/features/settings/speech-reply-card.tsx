import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { parseAudioConfig, type AudioConfigPublic, type BuiltinSpeechProtocolId } from "@asterdesk/shared";
import { Button, Input } from "../../components/ui";
import { VoiceCatalog } from "./voice-catalog";
import { AudioConfigDialog } from "./audio-config-dialog";
import { api } from "../../lib/api";
import { SettingsRow } from "./primitives";
import "./assistant-voice.css";

const empty = { endpoint: "", apiKey: "", protocol: "fish_audio" as BuiltinSpeechProtocolId, modelId: "", voice: "", enabled: true, voices: [] as Array<{ name: string; id: string }> };
const draftFrom = (config: AudioConfigPublic | null) => config ? {
  endpoint: config.endpoint, protocol: config.protocol, modelId: config.modelId,
  voice: config.voice ?? "", apiKey: "", enabled: config.enabled !== false,
  voices: config.voices ?? (config.voice ? [{ name: config.voice, id: config.voice }] : []),
} : empty;
const protocolNames = { fish_audio: "Fish Audio", openai_audio: "OpenAI Audio", openai_chat_audio: "OpenAI Chat Audio" };

export function SpeechReplyCard({ onBusyChange }: { onBusyChange?: (busy: boolean) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(empty);
  const [saved, setSaved] = useState<AudioConfigPublic | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [library, setLibrary] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const active = useRef(true);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  useEffect(() => {
    active.current = true;
    let cancelled = false;
    api.getAudioConfig().then(config => {
      if (!cancelled) { setSaved(config); setDraft(draftFrom(config)); setLoaded(true); }
    }).catch(e => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; active.current = false; };
  }, []);
  const activity = (value: boolean) => { lock.current = value; setBusy(value); onBusyChange?.(value); };
  const change = (key: "endpoint" | "apiKey" | "modelId" | "protocol", value: string) => {
    setDraft(old => ({ ...old, [key]: value })); setStatus("");
  };
  const persist = async (clear = false, next = draft) => {
    if (lock.current) return;
    activity(true); setError(""); setStatus("");
    try {
      const config = await api.setAudioConfig(clear ? null : parseAudioConfig(next));
      if (active.current) {
        setSaved(config); setDraft(draftFrom(config)); setEditing(false);
        setStatus(t("settings.speechReplySaved"));
      }
    } catch (e) { if (active.current) setError(String(e)); }
    finally { if (active.current) activity(false); }
  };
  const field = (key: "endpoint" | "apiKey" | "modelId") => <Input disabled={!loaded || busy}
    type={key === "apiKey" ? "password" : "text"} value={draft[key]} autoComplete="off"
    onChange={event => change(key, event.target.value)}
    aria-label={t(key === "endpoint" ? "settings.audioEndpoint" : key === "apiKey" ? "settings.apiKey" : "settings.speechReplyModel")} />;
  const current = saved?.voices?.find(item => item.id === saved.voice)?.name ?? saved?.voice;
  return <div className="assistant-voice-settings">
    <p className="assistant-voice-intro">{t("settings.assistantVoiceDesc")}</p>
    <section className="assistant-voice-summary" aria-label={t("settings.audioEdit")}>
      <span className="assistant-voice-avatar" aria-hidden="true">≈</span>
      <div className="assistant-voice-summary-text">
        <strong>{saved ? protocolNames[saved.protocol] : t("settings.voiceServiceEmpty")}</strong>
        <div className="assistant-voice-meta">{saved ? <><span>{new URL(saved.endpoint).host}</span><span>{saved.modelId}</span></> : t("settings.audioKeyHelp")}</div>
      </div>
      <Button disabled={!loaded || busy} onClick={() => { setDraft(draftFrom(saved)); setError(""); setEditing(true); }}>{t("settings.audioEdit")}</Button>
    </section>
    <label className="assistant-voice-toggle">
      <span>{t("settings.voiceEnabled")}</span>
      <input type="checkbox" role="switch" checked={Boolean(saved && saved.enabled !== false)} disabled={!saved || busy}
        onChange={() => { if (saved) void persist(false, { ...draftFrom(saved), enabled: saved.enabled === false }); }} />
    </label>
    <h3 className="assistant-voice-label">{t("settings.voiceCurrent")}</h3>
    <section className="assistant-voice-summary" aria-label={t("settings.voiceCurrent")}>
      <span className="assistant-voice-avatar" aria-hidden="true">{Array.from(current ?? "♪")[0]}</span>
      <div className="assistant-voice-summary-text"><strong>{current ?? t("settings.voiceNotSelected")}</strong>
        <div className="assistant-voice-meta">{t("settings.voiceCurrentHelp")}</div></div>
      <Button disabled={!saved || busy} onClick={() => setLibrary(true)}>{t("settings.voiceChoose")}</Button>
    </section>
    {status && <span role="status" className="assistant-voice-status">{status}</span>}
    {!editing && error && <p role="alert">{error}</p>}
    <AudioConfigDialog open={editing} busy={busy} onClose={() => setEditing(false)} title={t("settings.audioEdit")} footer={<>
      <Button disabled={busy} onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
      <Button disabled={busy || !saved} onClick={() => void persist(true)}>{t("settings.speechReplyClear")}</Button>
      <Button disabled={busy} onClick={() => void persist()}>{t("common.save")}</Button>
    </>}>
      <SettingsRow title={t("settings.audioEndpoint")}>{field("endpoint")}</SettingsRow>
      <SettingsRow title={t("settings.apiKey")} description={t("settings.audioKeyHelp")}>{field("apiKey")}</SettingsRow>
      <SettingsRow title={t("settings.speechReplyProtocol")}>
        <select aria-label={t("settings.speechReplyProtocol")} value={draft.protocol} disabled={busy} onChange={event => change("protocol", event.target.value)}>
          {Object.entries(protocolNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </SettingsRow>
      <SettingsRow title={t("settings.speechReplyModel")}>{field("modelId")}</SettingsRow>
      {error && <p role="alert">{error}</p>}
    </AudioConfigDialog>
    {saved && library && <VoiceCatalog config={saved} onSaved={config => { setSaved(config); setDraft(draftFrom(config)); }}
      onClose={() => setLibrary(false)} onBusyChange={activity} />}
  </div>;
}
