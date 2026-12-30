import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { DurableMemory, MemoryOrigin } from "../lib/api";
import { Markdown } from "./Markdown";
import { Button, Textarea } from "./ui";
import { PROFILE_SECTIONS } from "./personal-profile";
import { PROFILE_CHAPTER_LIMIT, profileCharacterCount, usePersonalProfileDocument } from "./use-personal-profile-document";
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
  const returnFocus = useRef(false);
  const lastSection = useRef(profile.editingSection);
  const editing = profile.draft !== null;
  const historical = profile.selectedVersionId !== profile.currentVersionId;
  const ready = profile.ready && (!!profile.document || loaded);
  const reading = profile.loading || (!profile.document && loading);
  const canEdit = !busy && ready && !reading && !historical && !editing;
  useEffect(() => {
    if (editing) {
      lastSection.current = profile.editingSection;
      article.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
    } else if (returnFocus.current) {
      article.current?.querySelector<HTMLElement>(`[data-profile-section="${lastSection.current}"]`)?.focus({ preventScroll: true });
      returnFocus.current = false;
    }
  }, [editing, profile.editingSection]);
  useEffect(() => {
    const input = article.current?.querySelector<HTMLTextAreaElement>("textarea");
    if (input?.style) {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    }
  }, [profile.draft]);

  return <article ref={article} className="memory-profile-document" aria-labelledby="memory-profile-title" aria-busy={reading || profile.saving}>
    <div className="memory-profile-paper">
      <header className="memory-profile-document-header">
        <h3 id="memory-profile-title" tabIndex={-1}>{t("memoryManager.profile")}</h3>
        {!editing && <Button className="memory-profile-edit" variant="ghost" disabled={!canEdit} onClick={() => profile.edit(memories)}>{t("memoryManager.edit")}</Button>}
      </header>
      <div className="memory-profile-version-bar">
        <label>{t("memoryManager.profileVersions")}<select aria-label={t("memoryManager.profileVersions")} value={profile.selectedVersionId ?? ""} disabled={busy || reading || editing || !profile.versions.length} onChange={event => void profile.selectVersion(event.target.value)}>
          {!profile.versions.length && <option value="">{t(profile.ready ? "memoryManager.profileUnversioned" : "memoryManager.loading")}</option>}
          {profile.versions.map(version => <option value={version.id} key={version.id}>{version.source === "daily" ? version.day : t("memoryManager.profileVersion", version)} · {t(version.source === "daily" ? "memoryManager.profileDaily" : version.source === "compaction" ? "memoryManager.profileCompaction" : "memoryManager.profileManual")}{version.id === profile.currentVersionId ? ` · ${t("memoryManager.profileLatest")}` : ""}</option>)}
        </select></label>
        {historical && <Button variant="ghost" disabled={busy || reading} onClick={() => { if (profile.currentVersionId) void profile.selectVersion(profile.currentVersionId); }}>{t("memoryManager.profileReturnLatest")}</Button>}
        {historical && profile.document && <Button variant="ghost" disabled={busy || reading || profile.saving} onClick={() => void profile.restoreSelected()}>{t("memoryManager.profileRestoreVersion")}</Button>}
        {profile.document && <span className="memory-profile-version-date">{renderTimestamp(profile.document.createdAt)}</span>}
      </div>
      <p className="memory-profile-version-help">{t("memoryManager.profileVersionHelp")}</p>
      {historical && <p role="status">{t("memoryManager.profileHistorical")}</p>}
      {profile.loadFailed && <div className="memory-profile-error" role="alert"><p>{t("memoryManager.profileLoadFailed")}</p><Button variant="ghost" disabled={busy} onClick={() => void profile.reload()}>{t("common.retry")}</Button></div>}
      {profile.saved && <p role="status">{t("memoryManager.changesSaved")}</p>}
      {reading ? <p role="status">{t("memoryManager.loading")}</p> : !ready ? null : <>
        {!profile.document && <p className="memory-profile-version-help">{t("memoryManager.profileLegacy")}</p>}
        {!historical && <p className="memory-profile-inline-help" id="memory-profile-inline-help">{t("memoryManager.profileInlineHelp")}</p>}
        {PROFILE_SECTIONS.map(section => {
          const records = memories.filter(memory => (PROFILE_SECTIONS.includes(memory.profileSection ?? "personal") ? memory.profileSection ?? "personal" : "personal") === section);
          const content = profile.document?.sections.find(chapter => chapter.section === section)?.content;
          const chapter = profile.editingSection === section ? profile.draft?.find(item => item.section === section) : null;
          return <section className="memory-profile-section" key={section} aria-labelledby={`memory-profile-${section}`}>
            <h4 id={`memory-profile-${section}`}>{labelSection(section)}</h4>
            {chapter ? <div className="memory-profile-inline-editor">
              <Textarea id={`memory-profile-draft-${section}`} aria-label={labelSection(section)} aria-describedby="memory-profile-inline-help" aria-invalid={profile.tooLong || undefined} disabled={busy} readOnly={profile.saving} rows={3} value={chapter.content}
                onChange={event => profile.change(section, event.target.value)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                    if (event.key === "Escape") event.stopPropagation();
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault(); event.stopPropagation();
                    if (!busy && !profile.saving) { returnFocus.current = true; profile.cancel(); }
                  } else if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault(); event.stopPropagation();
                    if (!busy) { returnFocus.current = true; void profile.save(); }
                  }
                }}
                onBlur={() => { if (!busy) { returnFocus.current = false; void profile.save(); } }} />
              <small>{t("memoryManager.profileChapterCount", { count: profileCharacterCount(chapter.content), limit: PROFILE_CHAPTER_LIMIT })}</small>
              {profile.tooLong && <p className="memory-profile-error" role="alert">{t("memoryManager.profileTooLong")}</p>}
              {profile.saveFailed && <p className="memory-profile-error" role="alert">{t("memoryManager.profileSaveFailed")}</p>}
              {profile.saving && <p role="status">{t("common.saving")}</p>}
            </div> : <div className="memory-profile-preview" data-profile-section={section} role={canEdit ? "button" : undefined} tabIndex={canEdit ? 0 : undefined}
              aria-label={canEdit ? t("memoryManager.profileEditChapter", { chapter: labelSection(section) }) : undefined} aria-describedby={canEdit ? "memory-profile-inline-help" : undefined}
              onDoubleClick={canEdit ? event => { if (!(event.target as HTMLElement).closest("a,button,input,textarea,select,summary")) profile.edit(memories, section); } : undefined}
              onKeyDown={canEdit ? event => {
                if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); profile.edit(memories, section); }
              } : undefined}>
              {profile.document ? content ? <div className="memory-manager-reading"><Markdown source={content} /></div> : <p className="memory-profile-section-empty">{t("memoryManager.profileSectionEmpty")}</p>
                : records.length ? records.map(memory => <div className="memory-profile-entry" key={memory.id}><div className="memory-manager-reading"><Markdown source={memory.content} /></div></div>)
                  : <p className="memory-profile-section-empty">{t("memoryManager.profileSectionEmpty")}</p>}
            </div>}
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
