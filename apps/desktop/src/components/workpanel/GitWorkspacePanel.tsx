import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GitProjectDetails } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { shortenPath } from "../../lib/project-archive";
import { useAppStore } from "../../stores/app-store";
import { TooltipButton } from "../ui";
import { IconBranch, IconRefresh } from "../icons";

export function GitWorkspacePanel() {
  const { t } = useTranslation();
  const sessions = useAppStore((state) => state.sessions);
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const activeSession = sessions.find((session) => session.id === activeSessionId);
  const projectPath = activeSession?.projectPath?.trim() || null;
  const [details, setDetails] = useState<GitProjectDetails | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const refresh = async () => {
    if (!projectPath) {
      setDetails(null);
      setError(null);
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const value = await api.projectGitDetails(projectPath);
      if (requestId !== requestRef.current) return;
      setDetails(value);
    } catch (cause) {
      if (requestId !== requestRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      setDetails(null);
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [projectPath]);

  return (
    <div className="git-workspace-panel">
      {!projectPath ? (
        <div className="projects-git-status">{t("project.gitNoRepository")}</div>
      ) : loading ? (
        <div className="projects-git-status">{t("project.gitLoading")}</div>
      ) : error ? (
        <div className="projects-git-status is-error">{error}</div>
      ) : !details?.repository ? (
        <div className="projects-git-status">{t("project.gitNoRepository")}</div>
      ) : (
        <div className="projects-git-grid">
          <section className="projects-git-card" aria-labelledby="git-workspace-repository">
            <div className="projects-git-card-heading">
              <h4 id="git-workspace-repository">{t("project.gitRepository")}</h4>
              <TooltipButton
                type="button"
                className="projects-icon-btn"
                tooltip={t("project.gitRefresh")}
                ariaLabel={t("project.gitRefresh")}
                disabled={loading || !projectPath}
                onClick={() => void refresh()}
              >
                <IconRefresh size={14} />
              </TooltipButton>
            </div>
            <code className="projects-git-path" title={details.root}>
              {details.repository.remote || details.root}
            </code>
            <div className="projects-git-meta">
              {(details.currentWorktree?.branch || details.repository.branch) ? (
                <span><IconBranch size={12} /> {details.currentWorktree?.branch || details.repository.branch}</span>
              ) : null}
              {details.repository.head ? (
                <span title={details.repository.head}>
                  {t("project.gitHead", { sha: details.repository.head.slice(0, 8) })}
                </span>
              ) : null}
            </div>
          </section>
          <section className="projects-git-card" aria-labelledby="git-workspace-worktrees">
            <h4 id="git-workspace-worktrees">{t("project.gitWorktrees", { count: details.worktrees.length })}</h4>
            {details.worktrees.length === 0 ? <div className="projects-git-muted">{t("project.gitNoWorktrees")}</div> : (
              <div className="projects-git-list">
                {details.worktrees.map((worktree) => (
                  <div className={`projects-git-list-row projects-git-worktree-row ${details.currentWorktree?.path === worktree.path ? "is-current" : ""}`} key={`${worktree.path}:${worktree.head}`}>
                    <span className="projects-git-worktree-main">
                      <span className="projects-git-list-primary">{worktree.branch || t("project.gitDetached")}</span>
                      <span className="projects-git-list-secondary" title={worktree.path}>{shortenPath(worktree.path)}</span>
                    </span>
                    {details.currentWorktree?.path === worktree.path ? <span className="projects-git-current">{t("project.gitCurrentWorktree")}</span> : null}
                  </div>
                ))}
              </div>
            )}
          </section>
          <section className="projects-git-card" aria-labelledby="git-workspace-changes">
            <h4 id="git-workspace-changes">{t("project.gitWorkspace")}</h4>
            <div className="projects-git-workspace-summary">
              <span className={details.workspace.clean ? "is-clean" : "is-dirty"}>{details.workspace.clean ? t("project.gitClean") : t("project.gitDirty")}</span>
              <span>{t("project.gitChanges", { count: details.workspace.files.length })}</span>
              <span className="projects-git-additions">+{details.workspace.additions}</span>
              <span className="projects-git-deletions">−{details.workspace.deletions}</span>
            </div>
            {details.workspace.files.length > 0 ? (
              <div className="projects-git-list">
                {details.workspace.files.slice(0, 12).map((file) => (
                  <div className="projects-git-list-row" key={`${file.path}:${file.status}`}>
                    <span className="projects-git-status-letter">{file.status[0]?.toUpperCase()}</span>
                    <span className="projects-git-list-primary" title={file.path}>{file.path}</span>
                    <span className="projects-git-list-secondary"><span className="projects-git-additions">+{file.additions}</span>{" "}<span className="projects-git-deletions">−{file.deletions}</span></span>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
          <section className="projects-git-card" aria-labelledby="git-workspace-commits">
            <h4 id="git-workspace-commits">{t("project.gitCommits")}</h4>
            {details.commits.length === 0 ? <div className="projects-git-muted">{t("project.gitNoCommits")}</div> : (
              <div className="projects-git-list">
                {details.commits.slice(0, 8).map((commit) => (
                  <div className="projects-git-list-row" key={commit.sha}>
                    <span className="projects-git-list-primary" title={commit.subject}><code>{commit.shortSha}</code> {commit.subject}</span>
                    <span className="projects-git-list-secondary">{commit.author}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
