import { type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { GitProjectDetails } from "@asterdesk/shared";
import { Button, TooltipButton } from "../../components/ui";
import {
  IconBranch,
  IconChat,
  IconFolder,
  IconFolderOpen,
  IconPencil,
  IconPlus,
  IconRefresh,
} from "../../components/icons";
import { CommitGraph } from "../../components/workpanel/CommitGraph";
import { buildGitCommitGraph } from "../../lib/git-commit-graph";
import {
  formatUpdated,
  sessionTimestamp,
  shortenPath,
  type ProjectIndexItem,
  type SessionIndexRecord,
} from "../../lib/project-archive";

/*
  The detail half of the selected project card. The selected row above already
  carries the name, the status tag, and the path, so this panel never repeats
  them: it opens with the action bar, then the read-only facts (folders and
  branch), then the sessions section. Actions arrive as a node because the
  anchored menu is owned by the page that holds the project state.
*/
export function ProjectDetailPanel({
  project,
  sessions,
  displayedCount,
  hiddenCount,
  initialCount,
  locale,
  actions,
  onOpenSession,
  onNewTask,
  onRenameSession,
  onShowMore,
  onShowLess,
  gitDetails,
  gitDetailsLoading,
  gitDetailsError,
  onRefreshGit,
  onOpenFolder,
}: {
  project: ProjectIndexItem;
  /** Already sliced to the visible batch. */
  sessions: readonly SessionIndexRecord[];
  /** Rows the session list is allowed to render (matches the section label). */
  displayedCount: number;
  hiddenCount: number;
  initialCount: number;
  locale?: string;
  actions?: ReactNode;
  onOpenSession: (sessionId: string) => void;
  onNewTask: () => void;
  onRenameSession: (session: SessionIndexRecord) => void;
  onShowMore: () => void;
  onShowLess: () => void;
  gitDetails?: GitProjectDetails | null;
  gitDetailsLoading?: boolean;
  gitDetailsError?: string | null;
  onRefreshGit?: () => void;
  onOpenFolder?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="projects-detail-bar">
        <Button
          size="sm"
          variant="ghost"
          className="projects-detail-new"
          onClick={onNewTask}
        >
          <IconPlus size={13} />
          {t("project.newTask")}
        </Button>
        {onOpenFolder ? (
          <Button size="sm" variant="ghost" onClick={onOpenFolder}>
            <IconFolderOpen size={13} />
            {t("project.openFolder")}
          </Button>
        ) : null}
        {actions}
      </div>

      <div className="projects-detail-facts">
        <div
          className="projects-detail-roots"
          role="group"
          aria-label={t("project.foldersLabel")}
        >
          {project.roots.map((root) => (
            <span className="projects-detail-root" key={root.path} title={root.path}>
              <IconFolder size={12} aria-hidden />
              <span>{shortenPath(root.path)}</span>
            </span>
          ))}
        </div>
        {project.branch ? (
          <span className="projects-detail-root is-branch" title={project.branch}>
            <IconBranch size={12} aria-hidden />
            <span>{project.branch}</span>
          </span>
        ) : null}
      </div>

      <section className="projects-git-overview" aria-labelledby="projects-git-title">
        <div className="projects-detail-header projects-git-header">
          <div>
            <div className="projects-detail-label" id="projects-git-title">
              {t("project.gitTitle")}
            </div>
            <div className="projects-git-caption">{t("project.gitDescription")}</div>
          </div>
          {onRefreshGit ? (
            <TooltipButton
              type="button"
              className="projects-icon-btn"
              tooltip={t("project.gitRefresh")}
              ariaLabel={t("project.gitRefresh")}
              disabled={gitDetailsLoading}
              onClick={onRefreshGit}
            >
              <IconRefresh size={14} />
            </TooltipButton>
          ) : null}
        </div>
        {gitDetailsLoading ? (
          <div className="projects-git-status">{t("project.gitLoading")}</div>
        ) : gitDetailsError ? (
          <div className="projects-git-status is-error">{gitDetailsError}</div>
        ) : !gitDetails?.repository ? (
          <div className="projects-git-status">{t("project.gitNoRepository")}</div>
        ) : (
          <div className="projects-git-grid">
            <section className="projects-git-card" aria-labelledby="projects-repository-title">
              <h4 id="projects-repository-title">{t("project.gitRepository")}</h4>
              <code className="projects-git-path" title={gitDetails.root}>
                {gitDetails.repository.remote || gitDetails.root}
              </code>
              <div className="projects-git-meta">
                {gitDetails.repository.branch ? (
                  <span><IconBranch size={12} /> {gitDetails.repository.branch}</span>
                ) : null}
                {gitDetails.repository.head ? (
                  <span title={gitDetails.repository.head}>
                    {t("project.gitHead", { sha: gitDetails.repository.head.slice(0, 8) })}
                  </span>
                ) : null}
              </div>
            </section>

            <section className="projects-git-card" aria-labelledby="projects-worktrees-title">
              <h4 id="projects-worktrees-title">
                {t("project.gitWorktrees", { count: gitDetails.worktrees.length })}
              </h4>
              {gitDetails.worktrees.length === 0 ? (
                <div className="projects-git-muted">{t("project.gitNoWorktrees")}</div>
              ) : (
                <div className="projects-git-list">
                  {gitDetails.worktrees.map((worktree) => (
                    <div className="projects-git-list-row" key={`${worktree.path}:${worktree.head}`}>
                      <span className="projects-git-list-primary" title={worktree.path}>
                        {worktree.branch || t("project.gitDetached")}
                      </span>
                      <span className="projects-git-list-secondary" title={worktree.path}>
                        {shortenPath(worktree.path)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="projects-git-card" aria-labelledby="projects-commits-title">
              <h4 id="projects-commits-title">{t("project.gitCommits")}</h4>
              {gitDetails.commits.length === 0 ? (
                <div className="projects-git-muted">{t("project.gitNoCommits")}</div>
              ) : (
                <div className="projects-git-list git-graph-list">
                  {buildGitCommitGraph(gitDetails.commits.slice(0, 6)).map((row) => (
                    <div
                      className={`projects-git-list-row git-graph-row${row.isMerge ? " is-merge" : ""}`}
                      key={row.commit.sha}
                    >
                      <CommitGraph row={row} />
                      <span className="projects-git-list-primary" title={row.commit.subject}>
                        <code>{row.commit.shortSha}</code> {row.commit.subject}
                      </span>
                      <span className="projects-git-list-secondary">{row.commit.author}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="projects-git-card" aria-labelledby="projects-workspace-title">
              <h4 id="projects-workspace-title">{t("project.gitWorkspace")}</h4>
              <div className="projects-git-workspace-summary">
                <span className={gitDetails.workspace.clean ? "is-clean" : "is-dirty"}>
                  {gitDetails.workspace.clean ? t("project.gitClean") : t("project.gitDirty")}
                </span>
                <span>{t("project.gitChanges", { count: gitDetails.workspace.files.length })}</span>
                <span className="projects-git-additions">+{gitDetails.workspace.additions}</span>
                <span className="projects-git-deletions">−{gitDetails.workspace.deletions}</span>
              </div>
              {gitDetails.workspace.files.length > 0 ? (
                <div className="projects-git-list">
                  {gitDetails.workspace.files.slice(0, 8).map((file) => (
                    <div className="projects-git-list-row" key={`${file.path}:${file.status}`}>
                      <span className="projects-git-status-letter">{file.status[0].toUpperCase()}</span>
                      <span className="projects-git-list-primary" title={file.path}>{file.path}</span>
                      <span className="projects-git-list-secondary">
                        <span className="projects-git-additions">+{file.additions}</span>{" "}
                        <span className="projects-git-deletions">−{file.deletions}</span>
                      </span>
                    </div>
                  ))}
                  {gitDetails.workspace.truncated ? (
                    <div className="projects-git-muted">{t("project.gitMoreFiles")}</div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        )}
      </section>

      <div className="projects-detail-header">
        <div className="projects-detail-label">
          {t("project.sessionsCount", { count: displayedCount })}
        </div>
      </div>

      {displayedCount === 0 ? (
        <div className="projects-detail-empty">{t("project.noSessions")}</div>
      ) : (
        <div className="projects-detail-tasks">
          {sessions.map((session) => {
            const title = session.title || session.id;
            return (
              <div
                key={session.id}
                className="projects-detail-task-row"
                onContextMenu={(event) => {
                  event.preventDefault();
                  onRenameSession(session);
                }}
              >
                <button
                  type="button"
                  className="projects-detail-task"
                  onClick={() => onOpenSession(session.id)}
                  title={title}
                >
                  <IconChat size={13} className="projects-detail-task-icon" />
                  <span className="projects-detail-task-title">{title}</span>
                  <span className="projects-detail-task-updated">
                    {formatUpdated(
                      sessionTimestamp(session.updatedAt),
                      locale,
                      t("project.updatedNever"),
                    )}
                  </span>
                </button>
                <TooltipButton
                  type="button"
                  className="projects-detail-task-rename"
                  tooltip={t("session.renameAction", { title })}
                  ariaLabel={t("session.renameAction", { title })}
                  onClick={() => onRenameSession(session)}
                >
                  <IconPencil size={13} aria-hidden />
                </TooltipButton>
              </div>
            );
          })}
        </div>
      )}

      {hiddenCount > 0 ? (
        <Button
          size="sm"
          variant="ghost"
          className="projects-detail-more"
          onClick={onShowMore}
        >
          {t("project.showMoreSessions", { count: hiddenCount })}
        </Button>
      ) : displayedCount > initialCount ? (
        <Button
          size="sm"
          variant="ghost"
          className="projects-detail-more"
          onClick={onShowLess}
        >
          {t("project.showFewerSessions")}
        </Button>
      ) : null}
    </>
  );
}
