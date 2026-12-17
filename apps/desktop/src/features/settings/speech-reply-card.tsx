import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { parseAudioConfig, type AudioConfigPublic, type BuiltinSpeechProtocolId } from "@asterdesk/shared";
/** OS-level options remain reachable inside the native dialog top layer. */
function SettingsMenuSelect({ label, value, disabled, onChange, options }: {
  label: string; value: string; disabled?: boolean; onChange: (id: string) => void;
  options: Array<{ id: string; label: string }>;
}) {
  return <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
    {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
  </select>;
}
import { Button, Input } from "../../components/ui";
import { AudioConfigDialog } from "./audio-config-dialog";
import { api } from "../../lib/api";
import { SettingsCard, SettingsRow } from "./primitives";

const empty = { endpoint: "", apiKey: "", protocol: "fish_audio" as BuiltinSpeechProtocolId, modelId: "", voice: "", voices: [] as Array<{ name: string; id: string }> };
const draftFrom = (config: AudioConfigPublic | null) => config ? {
  endpoint: config.endpoint, protocol: config.protocol, modelId: config.modelId,
  voice: config.voice ?? "", apiKey: "",
  voices: config.voices ?? (config.voice ? [{ name: config.voice, id: config.voice }] : []),
} : empty;
export function SpeechReplyCard() {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(empty);
  const [saved, setSaved] = useState<AudioConfigPublic | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [name, setName] = useState("");
  const [voiceId, setVoiceId] = useState("");
  useEffect(() => {
    let active = true;
    api.getAudioConfig().then(config => {
      if (active) { setSaved(config); setDraft(draftFrom(config)); setLoaded(true); }
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, []);
  const change = (key: keyof typeof empty, value: string) => { setDraft(old => ({ ...old, [key]: value })); setStatus(""); };
  const persist = async (clear = false) => {
    setBusy(true); setError(""); setStatus("");
    try {
      const config = await api.setAudioConfig(clear ? null : parseAudioConfig(draft));
      setSaved(config); setDraft(draftFrom(config)); setEditing(false);
      setStatus(t("settings.speechReplySaved"));
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const addVoice = () => {
    const id = voiceId.trim();
    if (!name.trim() || !id || draft.voices.some(item => item.id === id) || draft.voices.length >= 32) return;
    setDraft(old => ({ ...old, voices: [...old.voices, { name: name.trim(), id }], voice: old.voice || id }));
    setName(""); setVoiceId("");
  };
  const field = (key: "endpoint" | "apiKey" | "modelId") => <Input disabled={!loaded || busy} type={key === "apiKey" ? "password" : "text"} value={draft[key]} autoComplete="off" onChange={event => change(key, event.target.value)} aria-label={t(key === "endpoint" ? "settings.audioEndpoint" : key === "apiKey" ? "settings.apiKey" : "settings.speechReplyModel")} />;
  return <SettingsCard title={t("settings.audioTitle")} description={t("settings.audioDesc")}>
    {saved && <><SettingsRow title={t("settings.audioEndpoint")}><span>{saved.endpoint}</span></SettingsRow>
      <SettingsRow title={t("settings.speechReplyModel")}><span>{saved.modelId}</span></SettingsRow>
      <SettingsRow title={t("settings.audioDefaultVoice")}><span>{saved.voices?.find(item => item.id === saved.voice)?.name ?? saved.voice ?? "—"}</span></SettingsRow></>}
    <Button disabled={!loaded || busy} onClick={() => { setDraft(draftFrom(saved)); setName(""); setVoiceId(""); setError(""); setEditing(true); }}>{t("settings.audioEdit")}</Button>
    {status && <span role="status">{status}</span>}
    {!editing && error && <p role="alert">{error}</p>}
    <AudioConfigDialog open={editing} busy={busy} onClose={() => setEditing(false)} title={t("settings.audioEdit")} footer={<>
      <Button disabled={busy} onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
      <Button disabled={busy} onClick={() => void persist(true)}>{t("settings.speechReplyClear")}</Button>
      <Button disabled={busy} onClick={() => void persist()}>{t("common.save")}</Button>
    </>}>
      <SettingsRow title={t("settings.audioEndpoint")}>{field("endpoint")}</SettingsRow>
      <SettingsRow title={t("settings.apiKey")} description={t("settings.audioKeyHelp")}>{field("apiKey")}</SettingsRow>
      <SettingsRow title={t("settings.speechReplyProtocol")}><SettingsMenuSelect label={t("settings.speechReplyProtocol")} value={draft.protocol} disabled={busy} onChange={value => change("protocol", value)} options={[
        { id: "fish_audio", label: "Fish Audio" }, { id: "openai_audio", label: "OpenAI Audio" }, { id: "openai_chat_audio", label: "OpenAI Chat Audio" },
      ]} /></SettingsRow>
      <SettingsRow title={t("settings.speechReplyModel")}>{field("modelId")}</SettingsRow>
      <SettingsRow title={t("settings.audioDefaultVoice")}><SettingsMenuSelect label={t("settings.audioDefaultVoice")} value={draft.voice} disabled={busy} onChange={value => change("voice", value)} options={[{ id: "", label: "—" }, ...draft.voices.map(item => ({ id: item.id, label: item.name }))]} /></SettingsRow>
      {draft.voices.map(item => <SettingsRow key={item.id} title={item.name} description={item.id}><Button disabled={busy} aria-label={`${t("common.delete")} ${item.name}`} onClick={() => setDraft(old => ({ ...old, voices: old.voices.filter(entry => entry.id !== item.id), voice: old.voice === item.id ? "" : old.voice }))}>{t("common.delete")}</Button></SettingsRow>)}
      <SettingsRow title={t("settings.audioVoiceName")}><Input disabled={busy} value={name} maxLength={80} onChange={event => setName(event.target.value)} aria-label={t("settings.audioVoiceName")} /></SettingsRow>
      <SettingsRow title={t("settings.speechReplyVoice")}><Input disabled={busy} value={voiceId} maxLength={64} onChange={event => setVoiceId(event.target.value)} aria-label={t("settings.speechReplyVoice")} /></SettingsRow>
      <Button disabled={busy || !name.trim() || !voiceId.trim() || draft.voices.some(item => item.id === voiceId.trim()) || draft.voices.length >= 32} onClick={addVoice}>{t("settings.audioAddVoice")}</Button>
      {error && <p role="alert">{error}</p>}
    </AudioConfigDialog>
  </SettingsCard>;
}
