import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { DurableMemory, MemoryOrigin } from "../lib/api";
import { Markdown } from "./Markdown";
import { Button } from "./ui";
import { PROFILE_SECTIONS } from "./personal-profile";

export function PersonalProfileDocument({ memories, origins, loading, loaded, busy, labelSection, labelOrigin, renderTimestamp, onEdit }: {
  memories: DurableMemory[];
  origins: MemoryOrigin[];
  loading: boolean;
  loaded: boolean;
  busy: boolean;
  labelSection: (section: string) => string;
  labelOrigin: (origin?: MemoryOrigin | null) => string;
  renderTimestamp: (value: number) => ReactNode;
  onEdit: (memory: DurableMemory) => void;
}) {
  const { t } = useTranslation();
  return <article className="memory-profile-document" aria-labelledby="memory-profile-title" aria-busy={loading}>
    <div className="memory-profile-paper">
      <header><h3 id="memory-profile-title" tabIndex={-1}>{t("memoryManager.profile")}</h3></header>
      {loading ? <p role="status">{t("memoryManager.loading")}</p> : !loaded ? null : PROFILE_SECTIONS.map(section => {
        const records = memories.filter(memory => (PROFILE_SECTIONS.includes(memory.profileSection ?? "personal") ? memory.profileSection ?? "personal" : "personal") === section);
        return <section className="memory-profile-section" key={section} aria-labelledby={`memory-profile-${section}`}>
          <h4 id={`memory-profile-${section}`}>{labelSection(section)}</h4>
          {records.length ? records.map(memory => <div className="memory-profile-entry" key={memory.id}>
            <div className="memory-manager-reading"><Markdown source={memory.content} /></div>
            <div className="memory-profile-record-tools">
              <details className="memory-profile-record-info">
                <summary>{t("memoryManager.profileRecordInfo")}</summary>
                <dl className="memory-manager-facts">
                  <div className="memory-manager-fact-wide"><dt>{t("memoryManager.titleField")}</dt><dd>{memory.title}</dd></div>
                  <div className="memory-manager-fact-wide"><dt>{t("memoryManager.sourceConversation")}</dt><dd>{labelOrigin(origins.find(origin => origin.entityId === memory.id))}</dd></div>
                  <div><dt>{t("memoryManager.createdAt")}</dt><dd>{renderTimestamp(memory.createdAt)}</dd></div>
                  <div><dt>{t("memoryManager.updatedAt")}</dt><dd>{renderTimestamp(memory.updatedAt)}</dd></div>
                  <div><dt>{t("memoryManager.source")}</dt><dd>{memory.source}</dd></div>
                  <div><dt>{t("memoryManager.partition")}</dt><dd>{t(memory.scope === "session" ? "memoryManager.scopeSession" : "memoryManager.scopeGlobal")}</dd></div>
                  {memory.scope === "global" && <div><dt>{t("memoryManager.confirmed")}</dt><dd>{t("memoryManager.yes")}</dd></div>}
                </dl>
              </details>
              <Button variant="ghost" disabled={busy} onClick={() => onEdit(memory)}>{t("memoryManager.edit")}</Button>
            </div>
          </div>) : <p className="memory-profile-section-empty">{t("memoryManager.profileSectionEmpty")}</p>}
        </section>;
      })}
    </div>
  </article>;
}
