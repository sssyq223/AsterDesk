import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AudioConfigPublic } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { Button, Input } from "../../components/ui";
import { AudioConfigDialog } from "./audio-config-dialog";

type Voice = { id: string; name: string; sampleUrl?: string };
const OPENAI_PRESET_VOICES: Voice[] = [
  "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse",
].map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) }));
export function VoiceCatalog({ config, onSaved, onClose, onBusyChange }: {
  config: AudioConfigPublic; onSaved: (config: AudioConfigPublic) => void;
  onClose: () => void; onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const isFish = config.protocol === "fish_audio";
  const [query, setQuery] = useState("");
  const [customVoice, setCustomVoice] = useState("");
  const [items, setItems] = useState<Voice[]>([]);
  const [favorites, setFavorites] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState("");
  const [page, setPage] = useState(1);
  const fileInput = useRef<HTMLInputElement>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const active = useRef(true);
  const lock = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; audio.current?.pause(); };
  }, []);
  const voices = config.voices ?? (config.voice ? [{ id: config.voice, name: config.voice }] : []);
  async function run(operation: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); onBusyChange(true); setError("");
    try { await operation(); }
    catch (e) { if (active.current) setError(String(e)); }
    finally {
      lock.current = false;
      if (active.current) { setBusy(false); onBusyChange(false); }
    }
  }
  async function search(next: number) {
    await run(async () => {
      const result = await api.searchAudioVoices(query.trim(), next);
      if (!active.current) return;
      setItems(result); setPage(next); setFavorites(false);
    });
  }
  async function save(next: Voice[], voice = config.voice ?? "") {
    const saved = await api.setAudioConfig({ endpoint: config.endpoint, protocol: config.protocol,
      modelId: config.modelId, enabled: config.enabled !== false, apiKey: "",
      voices: next.map(({ id, name }) => ({ id, name })), voice });
    if (active.current && saved) onSaved(saved);
  }
  async function preview(item: Voice) {
    if (playing === item.id) { audio.current?.pause(); setPlaying(""); return; }
    await run(async () => {
      audio.current?.pause(); setPlaying("");
      // Resolve signed sample URLs on demand; never persist expiring URLs or prefetch every favorite.
      const sampleUrl = item.sampleUrl ?? (await api.searchAudioVoices(item.id, 1)).find(v => v.id === item.id)?.sampleUrl;
      if (!active.current) return;
      if (!sampleUrl) throw new Error(t("settings.voicePreviewFailed"));
      const player = new Audio(sampleUrl); audio.current = player;
      player.onended = () => { if (active.current) setPlaying(""); };
      player.onerror = () => { if (active.current) { setPlaying(""); setError(t("settings.voicePreviewFailed")); } };
      await player.play();
      if (active.current) setPlaying(item.id); else player.pause();
    });
  }
  async function importFile(file?: File) {
    if (!file) return;
    await run(async () => {
      if (file.size > 200000) throw new Error(t("settings.voiceImportInvalid"));
      const data: unknown = JSON.parse(await file.text());
      if (!active.current) return;
      if (!Array.isArray(data) || data.length > 32) throw new Error(t("settings.voiceImportInvalid"));
      const merged = new Map(voices.map(v => [v.id, v]));
      for (const entry of data) {
        if (!entry || typeof entry !== "object") throw new Error(t("settings.voiceImportInvalid"));
        const v = entry as Record<string, unknown>;
        const id = v.id ?? v._id; const name = v.name ?? v.title;
        const validId = typeof id === "string" && (isFish ? /^[a-f0-9]{32}$/i.test(id) : id.trim().length > 0 && id.trim().length <= 64);
        if (!validId || typeof name !== "string" || !name.trim() || name.length > 80) throw new Error(t("settings.voiceImportInvalid"));
        merged.set(id.trim(), { id: id.trim(), name: name.trim() });
      }
      if (merged.size > 32) throw new Error(t("settings.voiceImportInvalid"));
      await save([...merged.values()]);
    });
  }
  const availableNonFish = [...voices, ...OPENAI_PRESET_VOICES.filter(p => !voices.some(v => v.id === p.id))];
  const list = !isFish
    ? availableNonFish.filter(v => v.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || v.id.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    : favorites ? voices.filter(v => v.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || v.id.includes(query.trim())) : items;
  const selected = voices.find(v => v.id === config.voice)?.name ?? config.voice ?? t("settings.voiceNotSelected");
  return <AudioConfigDialog open library busy={busy} title={t("settings.voiceChoose")} onClose={onClose} footer={<>
    <span className="voice-library-footnote">{t("settings.voiceCurrent")}: <strong>{selected}</strong></span>
    <Button disabled={busy} onClick={onClose}>{t("settings.voiceDone")}</Button>
  </>}>
    <p className="voice-library-description">{t("settings.voiceLibraryHelp")}</p>
    {!isFish ? (
      <form className="voice-library-toolbar" onSubmit={event => {
        event.preventDefault();
        const id = customVoice.trim();
        if (!id || id.length > 64) return;
        const next = voices.some(v => v.id === id) ? voices : [...voices, { id, name: id }];
        void run(async () => { await save(next, id); if (active.current) setCustomVoice(""); });
      }}>
        <div className="voice-library-search">
          <Input aria-label={t("settings.voiceChoose")} placeholder="alloy / nova / shimmer / custom voice ID" value={customVoice} onChange={e => setCustomVoice(e.target.value)} />
          <Button type="submit" disabled={busy || !customVoice.trim()}>{t("settings.voiceSetDefault")}</Button>
        </div>
      </form>
    ) : (
    <form className="voice-library-toolbar" onSubmit={event => { event.preventDefault(); void search(1); }}>
      <div className="voice-library-tabs" role="group" aria-label={t("settings.voiceLibrary")}>
        <button type="button" aria-pressed={favorites} disabled={busy} onClick={() => setFavorites(true)}>{t("settings.voiceFavorites")} <span>{voices.length}</span></button>
        <button type="button" aria-pressed={!favorites} disabled={busy} onClick={() => void search(1)}>{t("settings.voiceDiscover")}</button>
      </div>
      <div className="voice-library-search"><Input aria-label={t("settings.voiceSearch")} placeholder={t("settings.voiceSearchPlaceholder")} value={query} onChange={e => setQuery(e.target.value)} />
        <Button type="submit" disabled={busy}>{t("settings.voiceSearch")}</Button></div>
      <button type="button" className="voice-library-import" disabled={busy} onClick={() => fileInput.current?.click()}>{t("settings.voiceImport")}</button>
      <input ref={fileInput} className="voice-library-file" type="file" accept="application/json,.json" disabled={busy} aria-label={t("settings.voiceImport")}
        onChange={e => { void importFile(e.target.files?.[0]); e.target.value = ""; }} />
    </form>
    )}
    {error && <p role="alert">{error}</p>}
    <div className="voice-library-grid" aria-busy={busy}>
      {list.map((item, index) => {
        const collected = voices.some(v => v.id === item.id);
        return <article key={item.id} className="voice-library-card" data-selected={config.voice === item.id}>
          <div className="voice-library-card-head"><span className={`assistant-voice-avatar voice-avatar-${index % 4}`} aria-hidden="true">{Array.from(item.name)[0]}</span>
            <div className="voice-library-name"><strong>{item.name}</strong><small>{t(collected ? "settings.voiceCollected" : "settings.voicePublic")}</small></div>
            <button type="button" className="voice-library-star" aria-label={t(collected ? "settings.voiceUnfavorite" : "settings.voiceFavorite")} aria-pressed={collected} disabled={busy}
              onClick={() => void run(() => save(collected ? voices.filter(v => v.id !== item.id) : [...voices, item], collected && config.voice === item.id ? "" : config.voice))}>{collected ? "★" : "☆"}</button>
          </div>
          <p className="voice-library-id" title={item.id}>{item.id}</p>
          <div className="voice-library-card-actions">
            {isFish && <button type="button" className="voice-library-preview" disabled={busy} onClick={() => void preview(item)}><span aria-hidden="true">{playing === item.id ? "Ⅱ" : "▶"}</span>{t(playing === item.id ? "settings.voiceStopPreview" : "settings.voicePreview")}</button>}
            <Button disabled={busy || config.voice === item.id} onClick={() => void run(() => save(collected ? voices : [...voices, item], item.id))}>{t(config.voice === item.id ? "settings.audioDefaultVoice" : "settings.voiceSetDefault")}</Button>
          </div>
        </article>;
      })}
      {!list.length && <p className="voice-library-empty">{t(favorites ? "settings.voiceFavoritesEmpty" : "settings.voiceSearchEmpty")}</p>}
    </div>
    {!favorites && <nav className="voice-library-pagination" aria-label={t("settings.voiceDiscover")}><Button disabled={busy || page === 1} onClick={() => void search(page - 1)}>{t("settings.voicePrevious")}</Button><span>{page}</span><Button disabled={busy || items.length < 20 || page >= 50} onClick={() => void search(page + 1)}>{t("settings.voiceNext")}</Button></nav>}
  </AudioConfigDialog>;
}
