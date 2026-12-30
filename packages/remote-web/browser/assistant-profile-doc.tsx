import { useEffect, useState } from "react";
import type {
  RemoteAssistantCommand,
  RemoteProfileDocumentState,
  RemoteProfileSection,
  RemoteProfileSectionContent,
} from "@asterdesk/shared";
import { RemoteMarkdown } from "./markdown";

const CHAPTER_LIMIT = 20_000;
const DOCUMENT_LIMIT = 80_000;

const PROFILE_SECTIONS: readonly { id: RemoteProfileSection; label: string }[] = [
  { id: "work_learning", label: "工作/学习背景" },
  { id: "personal", label: "个人背景" },
  { id: "stable_preferences", label: "稳定偏好" },
  { id: "current_focus", label: "当前关注" },
  { id: "recent_activity", label: "近期动态" },
];

function charCount(text: string) {
  return Array.from(text).length;
}

function formatDateTime(ts: number) {
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function buildDraft(state: RemoteProfileDocumentState): RemoteProfileSectionContent[] {
  const existing = state.document?.sections ?? [];
  return PROFILE_SECTIONS.map(({ id }) => ({
    section: id,
    content: existing.find((item) => item.section === id)?.content ?? "",
  }));
}

export function PersonalProfileDocView({
  state,
  onSelectVersion,
  execute,
}: {
  state: RemoteProfileDocumentState;
  onSelectVersion(versionId: string): void;
  execute(input: RemoteAssistantCommand): Promise<boolean>;
}) {
  const [draft, setDraft] = useState<RemoteProfileSectionContent[] | null>(null);
  const [saved, setSaved] = useState(false);

  const selectedVersionId = state.document?.id ?? state.currentVersionId ?? "";
  const isHistorical = Boolean(state.currentVersionId && selectedVersionId && selectedVersionId !== state.currentVersionId);

  useEffect(() => {
    setDraft(null);
  }, [selectedVersionId, state.currentVersionId]);

  const tooLong = Boolean(
    draft && (
      draft.some((item) => charCount(item.content) > CHAPTER_LIMIT) ||
      draft.reduce((sum, item) => sum + charCount(item.content), 0) > DOCUMENT_LIMIT
    ),
  );

  async function save() {
    if (!draft || tooLong) return;
    setSaved(false);
    if (await execute({
      action: "saveProfileDocument",
      expectedVersionId: state.currentVersionId,
      sections: draft,
    })) {
      setDraft(null);
      setSaved(true);
    }
  }

  return <div className="ah-profile-doc">
    <div className="ah-profile-head">
      <div className="ah-profile-head-copy">
        <h3>个人画像</h3>
        {state.document && <small>{formatDateTime(state.document.createdAt)}</small>}
      </div>
      {!draft && !isHistorical && (
        <button type="button" className="ah-profile-edit-btn" onClick={() => { setDraft(buildDraft(state)); setSaved(false); }}>编辑画像</button>
      )}
      {isHistorical && state.currentVersionId && (
        <div className="ah-profile-actions">
          <button type="button" className="ah-profile-edit-btn" onClick={() => onSelectVersion(state.currentVersionId!)}>返回最新版本</button>
          {state.document && (
            <button type="button" className="ah-profile-edit-btn" onClick={() => {
              const sections = buildDraft(state);
              void execute({ action: "saveProfileDocument", expectedVersionId: state.currentVersionId, sections }).then(ok => {
                if (ok) setSaved(true);
              });
            }}>恢复此版本</button>
          )}
        </div>
      )}
    </div>

    <label className="ah-setting-row">
      <span>版本历史</span>
      <select
        aria-label="版本历史"
        value={selectedVersionId}
        disabled={Boolean(draft) || !state.versions.length}
        onChange={(e) => { if (e.target.value) onSelectVersion(e.target.value); }}
      >
        {!state.versions.length && <option value="">尚无版本</option>}
        {state.versions.map((v) => (
          <option key={v.id} value={v.id}>
            {`${v.source === "daily" ? v.day : `v${v.major}.${v.minor}`} · ${v.source === "daily" ? "每日提取" : v.source === "compaction" ? "压缩生成" : "手动编辑"}${v.id === state.currentVersionId ? " · 最新" : ""}`}
          </option>
        ))}
      </select>
    </label>

    <p className="ah-profile-help">压缩生成 v1.0、v2.0；手动编辑生成 v1.1、v1.2。首次压缩前，手动编辑从 v0.1 开始。</p>
    {isHistorical && <p className="ah-profile-notice" role="status">历史版本，只读。请返回最新版本后编辑。</p>}
    {saved && <p className="ah-profile-notice" role="status">个人画像已保存并同步到桌面端。</p>}

    {draft ? (
      <form className="ah-profile-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {PROFILE_SECTIONS.map(({ id, label }) => {
          const entry = draft.find((item) => item.section === id) ?? { section: id, content: "" };
          const count = charCount(entry.content);
          return (
            <label key={id} className="ah-profile-field">
              <div className="ah-profile-field-head">
                <span>{label}</span>
                <small>{count} / {CHAPTER_LIMIT} 字</small>
              </div>
              <textarea
                aria-label={label}
                value={entry.content}
                placeholder="本章节暂无记录。"
                onChange={(e) => {
                  const value = e.target.value;
                  setDraft((prev) => prev ? prev.map((item) => item.section === id ? { section: id, content: value } : item) : prev);
                }}
              />
            </label>
          );
        })}
        {tooLong && <p role="alert">内容过长：每章不得超过 20,000 字，全文不得超过 80,000 字。</p>}
        <div className="ah-profile-actions">
          <button type="button" onClick={() => setDraft(null)}>取消</button>
          <button className="ah-primary" disabled={tooLong}>保存画像</button>
        </div>
      </form>
    ) : (
      <div className="ah-profile-sections">
        {PROFILE_SECTIONS.map(({ id, label }) => {
          const content = state.document?.sections.find((item) => item.section === id)?.content?.trim();
          return (
            <section key={id} className="ah-profile-section">
              <h4>{label}</h4>
              {content ? <div className="ah-markdown ah-profile-body"><RemoteMarkdown text={content} breaks/></div> : <p className="ah-profile-empty">本章节暂无记录。</p>}
            </section>
          );
        })}
      </div>
    )}
  </div>;
}
