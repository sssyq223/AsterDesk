import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AudioConfigPublic } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { Button, Input } from "../../components/ui";

type Voice = { id: string; name: string; sampleUrl?: string };
export function VoiceCatalog({ config, onSaved }: { config: AudioConfigPublic; onSaved: (config: AudioConfigPublic) => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Voice[]>([]);
  const [favorites, setFavorites] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [samples, setSamples] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const audio = useRef<HTMLAudioElement | null>(null);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; audio.current?.pause(); }, []);
  const voices = config.voices ?? (config.voice ? [{ id: config.voice, name: config.voice }] : []);
  useEffect(() => {
    let active = true;
    const ids = voices.filter(v => /^[a-f0-9]{32}$/i.test(v.id)).map(v => v.id);
    void Promise.allSettled(ids.map(async id => {
      const rows = await api.searchAudioVoices(id, 1);
      const sample = rows.find(v => v.id === id)?.sampleUrl;
      if (active && sample) setSamples(old => ({ ...old, [id]: sample }));
    })).then(results => { if (active && results.some(r => r.status === "rejected")) setError(t("settings.voicePreviewFailed")); });
    return () => { active = false; };
  }, [config, t]);
  async function search(next: number) {
    const token = ++generation.current;
    setBusy(true); setError("");
    try { const result = await api.searchAudioVoices(query, next); if (token === generation.current) { setItems(result); setSamples(old => ({ ...old, ...Object.fromEntries(result.filter(v => v.sampleUrl).map(v => [v.id, v.sampleUrl!])) })); setPage(next); setFavorites(false); } }
    catch (e) { if (token === generation.current) setError(String(e)); }
    finally { if (token === generation.current) setBusy(false); }
  }
  async function save(next: Voice[], voice = config.voice ?? "") {
    setBusy(true); setError("");
    try {
      const saved = await api.setAudioConfig({ endpoint: config.endpoint, protocol: config.protocol, modelId: config.modelId, apiKey: "", voices: next, voice });
      if (saved) onSaved(saved);
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  async function importFile(file?: File) {
    if (!file) return;
    try {
      if (file.size > 200000) throw new Error(t("settings.voiceImportInvalid"));
      const data: unknown = JSON.parse(await file.text());
      if (!Array.isArray(data) || data.length > 32) throw new Error(t("settings.voiceImportInvalid"));
      const merged = new Map(voices.map(v => [v.id, v]));
      for (const entry of data) {
        if (!entry || typeof entry !== "object") throw new Error(t("settings.voiceImportInvalid"));
        const v = entry as Record<string, unknown>;
        const id = v.id ?? v._id; const name = v.name ?? v.title;
        if (typeof id !== "string" || !/^[a-f0-9]{32}$/i.test(id) || typeof name !== "string" || !name.trim() || name.length > 80) throw new Error(t("settings.voiceImportInvalid"));
        merged.set(id, { id, name: name.trim() });
      }
      if (merged.size > 32) throw new Error(t("settings.voiceImportInvalid"));
      await save([...merged.values()]);
    } catch (e) { setError(String(e)); }
  }
  return <section aria-label={t("settings.voiceLibrary")}>
    <h3>{t("settings.voiceLibrary")}</h3>
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
      <Button disabled={busy} onClick={() => setFavorites(true)}>{t("settings.voiceFavorites")}</Button>
      <Input aria-label={t("settings.voiceSearch")} value={query} onChange={e => setQuery(e.target.value)} />
      <Button disabled={busy} onClick={() => void search(1)}>{t("settings.voiceSearch")}</Button>
      <label>{t("settings.voiceImport")}<input type="file" accept="application/json,.json" disabled={busy} onChange={e => { void importFile(e.target.files?.[0]); e.target.value = ""; }} /></label>
    </div>
    {error && <p role="alert">{error}</p>}
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 12 }}>
      {(favorites ? voices : items).map(item => {
        const collected = voices.some(v => v.id === item.id);
        return <article key={item.id} style={{ border: "1px solid var(--ds-border-default)", borderRadius: 12, padding: 16 }}>
          <strong>{item.name}</strong><p style={{ overflowWrap: "anywhere" }}>{item.id}</p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Button disabled={!samples[item.id]} onClick={() => { audio.current?.pause(); const player = new Audio(samples[item.id]); audio.current = player; void player.play().catch(() => setError(t("settings.voicePreviewFailed"))); }}>{t("settings.voicePreview")}</Button>
            <Button disabled={busy} onClick={() => void save(collected ? voices.filter(v => v.id !== item.id) : [...voices, item], collected && config.voice === item.id ? "" : config.voice)}>{t(collected ? "settings.voiceUnfavorite" : "settings.voiceFavorite")}</Button>
            <Button disabled={busy || config.voice === item.id} onClick={() => void save(collected ? voices : [...voices, item], item.id)}>{t(config.voice === item.id ? "settings.audioDefaultVoice" : "settings.voiceSetDefault")}</Button>
          </div>
        </article>;
      })}
    </div>
    {!favorites && <div><Button disabled={busy || page === 1} onClick={() => void search(page - 1)}>{t("settings.voicePrevious")}</Button><Button disabled={busy || items.length < 20 || page >= 50} onClick={() => void search(page + 1)}>{t("settings.voiceNext")}</Button></div>}
  </section>;
}
