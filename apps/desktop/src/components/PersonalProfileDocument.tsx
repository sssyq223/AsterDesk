import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { DurableMemory, MemoryOrigin } from "../lib/api";
import { Markdown } from "./Markdown";
import { Button, Textarea } from "./ui";
import { PROFILE_SECTIONS } from "./personal-profile";
import { PROFILE_CHAPTER_LIMIT, PROFILE_DOCUMENT_LIMIT, profileCharacterCount, usePersonalProfileDocument } from "./use-personal-profile-document";
import "./PersonalProfileDocument.css";

export function PersonalProfileDocument({ sessionId, refreshKey, memories, origins, loading, loaded, busy, labelSection, labelOrigin, renderTimestamp }: {
  sessionId: string;
  refreshKey: number;
  memories: DurableMemory[];
  origins: MemoryOrigin[];
  loading: boolean;
  loaded: boolean;
  busy: boolean;
  labelSection: (section: string) => string;
  labelOrigin: (origin?: MemoryOrigin | null) => string;
  renderTimestamp: (value: number) => ReactNode;
}) {
  const { t } = useTranslation();
  const profile = usePersonalProfileDocument(sessionId, refreshKey);
  const article = useRef<HTMLElement>(null);
  const wasEditing = useRef(false);
  const editing = profile.draft !== null;
  const historical = profile.selectedVersionId !== profile.currentVersionId;
  const ready = profile.ready && (!!profile.document || loaded);
  const reading = profile.loading || (!profile.document && loading);
  useEffect(() => {
    if (editing) article.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    else if (wasEditing.current) article.current?.querySelector<HTMLButtonElement>(".memory-profile-edit")?.focus();
    wasEditing.current = editing;
  }, [editing]);

  return <article ref={article} className="memory-profile-document" aria-labelledby="memory-profile-title" aria-busy={reading || profile.saving}>
    <div className="memory-profile-paper">
      <header className="memory-profile-document-header">
        <h3 id="memory-profile-title" tabIndex={-1}>{t("memoryManager.profile")}</h3>
        {!editing && <Button className="memory-profile-edit" variant="ghost" disabled={busy || !ready || reading || historical} onClick={() => profile.edit(memories)}>{t("memoryManager.edit")}</Button>}
      </header>
      <div className="memory-profile-version-bar">
        <label>{t("memoryManager.profileVersions")}<select aria-label={t("memoryManager.profileVersions")} value={profile.selectedVersionId ?? ""} disabled={busy || reading || editing || !profile.versions.length} onChange={event => void profile.selectVersion(event.target.value)}>
          {!profile.versions.length && <option value="">{t(profile.ready ? "memoryManager.profileUnversioned" : "memoryManager.loading")}</option>}
          {profile.versions.map(version => <option value={version.id} key={version.id}>{t("memoryManager.profileVersion", version)} · {t(version.source === "compaction" ? "memoryManager.profileCompaction" : "memoryManager.profileManual")}{version.id === profile.currentVersionId ? ` · ${t("memoryManager.profileLatest")}` : ""}</option>)}
        </select></label>
        {historical && <Button variant="ghost" disabled={busy || reading} onClick={() => { if (profile.currentVersionId) void profile.selectVersion(profile.currentVersionId); }}>{t("memoryManager.profileReturnLatest")}</Button>}
        {profile.document && <span className="memory-profile-version-date">{renderTimestamp(profile.document.createdAt)}</span>}
      </div>
      <p className="memory-profile-version-help">{t("memoryManager.profileVersionHelp")}</p>
      {historical && <p role="status">{t("memoryManager.profileHistorical")}</p>}
      {profile.loadFailed && <div className="memory-profile-error" role="alert"><p>{t("memoryManager.profileLoadFailed")}</p><Button variant="ghost" disabled={busy} onClick={() => void profile.reload()}>{t("common.retry")}</Button></div>}
      {profile.saved && <p role="status">{t("memoryManager.changesSaved")}</p>}
      {editing ? <form className="memory-profile-form" onSubmit={event => { event.preventDefault(); if (!busy) void profile.save(); }}>
        <p id="memory-profile-limits">{t("memoryManager.profileEditorHelp", { chapterLimit: PROFILE_CHAPTER_LIMIT, totalLimit: PROFILE_DOCUMENT_LIMIT })}</p>
        {profile.draft?.map(chapter => <section className="memory-profile-section" key={chapter.section}>
          <h4><label htmlFor={`memory-profile-draft-${chapter.section}`}>{labelSection(chapter.section)}</label></h4>
          <Textarea id={`memory-profile-draft-${chapter.section}`} aria-label={labelSection(chapter.section)} aria-describedby="memory-profile-limits" aria-invalid={profileCharacterCount(chapter.content) > PROFILE_CHAPTER_LIMIT || undefined} disabled={busy || profile.saving} rows={8} value={chapter.content} onChange={event => profile.change(chapter.section, event.target.value)} />
          <small>{t("memoryManager.profileChapterCount", { count: profileCharacterCount(chapter.content), limit: PROFILE_CHAPTER_LIMIT })}</small>
        </section>)}
        {profile.tooLong && <p id="memory-profile-size-error" className="memory-profile-error" role="alert">{t("memoryManager.profileTooLong")}</p>}
        {profile.saveFailed && <p className="memory-profile-error" role="alert">{t("memoryManager.profileSaveFailed")}</p>}
        <div className="memory-manager-actions">
          <Button type="button" onClick={() => void profile.save()} disabled={busy || profile.saving || profile.tooLong}>{t(profile.saving ? "common.saving" : "common.save")}</Button>
          <Button type="button" variant="ghost" disabled={busy || profile.saving} onClick={profile.cancel}>{t("memoryManager.cancel")}</Button>
        </div>
      </form> : reading ? <p role="status">{t("memoryManager.loading")}</p> : !ready ? null : <>
        {!profile.document && <p className="memory-profile-version-help">{t("memoryManager.profileLegacy")}</p>}
        {PROFILE_SECTIONS.map(section => {
          const records = memories.filter(memory => (PROFILE_SECTIONS.includes(memory.profileSection ?? "personal") ? memory.profileSection ?? "personal" : "personal") === section);
          const content = profile.document?.sections.find(chapter => chapter.section === section)?.content;
          return <section className="memory-profile-section" key={section} aria-labelledby={`memory-profile-${section}`}>
            <h4 id={`memory-profile-${section}`}>{labelSection(section)}</h4>
            {profile.document ? content ? <div className="memory-manager-reading"><Markdown source={content} /></div> : <p className="memory-profile-section-empty">{t("memoryManager.profileSectionEmpty")}</p>
              : records.length ? records.map(memory => <div className="memory-profile-entry" key={memory.id}><div className="memory-manager-reading"><Markdown source={memory.content} /></div></div>)
                : <p className="memory-profile-section-empty">{t("memoryManager.profileSectionEmpty")}</p>}
          </section>;
        })}
        {!historical && loaded && memories.length > 0 && <footer>
          <details className="memory-profile-record-info">
            <summary>{t("memoryManager.profileRecordInfo")}</summary>
            {profile.document && <p>{t("memoryManager.profileLiveSources")}</p>}
            {memories.map(memory => <section key={memory.id} aria-label={memory.title}>
              <h5>{memory.title}</h5>
              <dl className="memory-manager-facts">
                <div className="memory-manager-fact-wide"><dt>{t("memoryManager.sourceConversation")}</dt><dd>{labelOrigin(origins.find(origin => origin.entityId === memory.id))}</dd></div>
                <div><dt>{t("memoryManager.createdAt")}</dt><dd>{renderTimestamp(memory.createdAt)}</dd></div>
                <div><dt>{t("memoryManager.updatedAt")}</dt><dd>{renderTimestamp(memory.updatedAt)}</dd></div>
                <div><dt>{t("memoryManager.source")}</dt><dd>{memory.source}</dd></div>
                <div><dt>{t("memoryManager.partition")}</dt><dd>{t(memory.scope === "session" ? "memoryManager.scopeSession" : "memoryManager.scopeGlobal")}</dd></div>
              </dl>
            </section>)}
          </details>
        </footer>}
      </>}
    </div>
  </article>;
}
