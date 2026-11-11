import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@asterdesk/shared";
import { IconFolder, IconSearch } from "../../components/icons";
import { useAppStore } from "../../stores/app-store";
import { visibleAfterSessionDeletion } from "../../lib/session-deletion";
import { normalizeProjectPath, sessionArchived } from "../../lib/sidebar-session-groups";

type ArchivedGroup = {
  key: string;
  name: string;
  sessions: SessionSummary[];
};

function projectName(path?: string): string {
  const clean = path?.replace(/[\\/]+$/, "").trim();
  if (!clean) return "";
  return clean.split(/[\\/]/).filter(Boolean).at(-1) ?? clean;
}

function formatArchivedAt(value: string | undefined, locale: string): string {
  const timestamp = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) return "";
  return new Intl.DateTimeFormat(locale || undefined, {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

export function ArchivedChatsPage() {
  const { t, i18n } = useTranslation();
  const allSessions = useAppStore((state) => state.sessions);
  const sessionDeletionStates = useAppStore((state) => state.sessionDeletionStates);
  const sessions = useMemo(() => visibleAfterSessionDeletion(allSessions, sessionDeletionStates), [allSessions, sessionDeletionStates]);
  const sessionMeta = useAppStore((state) => state.sessionMeta);
  const restoreSession = useAppStore((state) => state.restoreSession);
  const selectSession = useAppStore((state) => state.selectSession);
  const deleteSession = useAppStore((state) => state.deleteSession);
  const showToast = useAppStore((state) => state.showToast);
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  useEffect(() => {
    if (!armedDelete) return;
    const timer = window.setTimeout(() => setArmedDelete(null), 4000);
    return () => window.clearTimeout(timer);
  }, [armedDelete]);
  const requestDelete = async (id: string) => {
    if (deleting) return;
    if (armedDelete !== id) { setArmedDelete(id); return; }
    setArmedDelete(null);
    setDeleting(id);
    try { await deleteSession(id); }
    catch (error) { showToast(error instanceof Error ? error.message : String(error), { variant: "error" }); }
    finally { setDeleting(null); }
  };
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const locale = i18n.resolvedLanguage || i18n.language;

  const archived = useMemo(
    () => sessions.filter((session) => sessionArchived(session, sessionMeta[session.id])),
    [sessionMeta, sessions],
  );
  const projectOptions = useMemo(() => {
    const options = new Map<string, string>();
    for (const session of archived) {
      const key = normalizeProjectPath(session.projectPath) ?? "__none__";
      if (!options.has(key)) {
        options.set(
          key,
          key === "__none__"
            ? t("project.noProject", { defaultValue: "无项目" })
            : projectName(session.projectPath),
        );
      }
    }
    return [...options.entries()].sort((a, b) => a[1].localeCompare(b[1], locale));
  }, [archived, locale, t]);
  const groups = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase(locale || undefined);
    const grouped = new Map<string, ArchivedGroup>();
    for (const session of archived) {
      const key = normalizeProjectPath(session.projectPath) ?? "__none__";
      if (projectFilter !== "all" && key !== projectFilter) continue;
      const searchable = `${session.title} ${session.projectPath ?? ""}`.toLocaleLowerCase(locale || undefined);
      if (needle && !searchable.includes(needle)) continue;
      const group = grouped.get(key) ?? {
        key,
        name: key === "__none__"
          ? t("project.noProject", { defaultValue: "无项目" })
          : projectName(session.projectPath),
        sessions: [],
      };
      group.sessions.push(session);
      grouped.set(key, group);
    }
    return [...grouped.values()]
      .map((group) => ({
        ...group,
        sessions: [...group.sessions].sort((a, b) =>
          (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
        ),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [archived, locale, projectFilter, query, t]);

  return (
    <div className="archived-chats-page">
      <div className="archived-chats-toolbar">
        <label className="archived-chats-search">
          <IconSearch size={15} aria-hidden />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("chat.searchArchived", { defaultValue: "搜索已归档聊天" })}
            aria-label={t("chat.searchArchived", { defaultValue: "搜索已归档聊天" })}
          />
        </label>
        <select
          className="archived-chats-filter"
          value="all"
          aria-label={t("chat.archiveType", { defaultValue: "聊天类型" })}
          onChange={() => undefined}
        >
          <option value="all">{t("chat.allArchivedChats", { defaultValue: "全部聊天" })}</option>
        </select>
        <select
          className="archived-chats-filter"
          value={projectFilter}
          onChange={(event) => setProjectFilter(event.target.value)}
          aria-label={t("chat.archiveProject", { defaultValue: "项目" })}
        >
          <option value="all">{t("project.allProjects", { defaultValue: "所有项目" })}</option>
          {projectOptions.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </div>

      <div className="archived-chats-count">
        {t("chat.archivedCount", { defaultValue: "{{count}} 个聊天", count: archived.length })}
      </div>

      {groups.length === 0 ? (
        <div className="archived-chats-empty">
          {t("chat.noArchivedChats", { defaultValue: "暂无已归档的聊天" })}
        </div>
      ) : (
        <div className="archived-chats-groups">
          {groups.map((group) => (
            <section key={group.key} className="archived-chats-group" aria-labelledby={`archived-group-${group.key}`}>
              <div className="archived-chats-group-title" id={`archived-group-${group.key}`}>
                <span className="archived-chats-group-name"><IconFolder size={14} />{group.name}</span>
                <span>{group.sessions.length} 个聊天</span>
              </div>
              <div className="archived-chats-list">
                {group.sessions.map((session) => (
                  <div className="archived-chat-row" key={session.id}>
                    <button
                      type="button"
                      className="archived-chat-main"
                      onClick={() => void selectSession(session.id)}
                      title={session.title}
                    >
                      <strong>{session.title || t("chat.untitledTask")}</strong>
                      <time dateTime={session.updatedAt}>{formatArchivedAt(session.updatedAt, locale)}</time>
                    </button>
                    <span className="archived-chat-actions">
                      <button type="button" disabled={!!deleting} onClick={() => void requestDelete(session.id)}>
                        {t(armedDelete === session.id ? "nav.deleteTaskConfirm" : "nav.deleteTask")}
                      </button>
                      <button type="button" disabled={deleting === session.id} onClick={() => { setArmedDelete(null); restoreSession(session.id); }}>
                        {t("chat.unarchive", { defaultValue: "取消归档" })}
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
