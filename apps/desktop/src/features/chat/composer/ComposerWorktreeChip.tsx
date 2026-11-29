import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionWorkspaceEvidence } from "@asterdesk/shared";
import { api } from "../../../lib/api";
import { IconBranchLine, IconChevronDown } from "../../../components/icons";
import { summarizeSessionFileChanges } from "../../../lib/workspace-review";

type ComposerWorktreeChipProps = {
  /** Loaded history for the session, used to derive where it has been writing. */
  messages: Parameters<typeof summarizeSessionFileChanges>[0];
  /** Launch directory, shown only when it explains the session's shape. */
  workspacePath?: string;
};

/**
 * Shows which worktree this conversation is currently editing.
 *
 * Collapsed it shows exactly one worktree — the most recently written one — and
 * appends `+N` when the session also touched others. It deliberately does not
 * read "2 repositories": two repositories being edited at once is a different
 * claim from having written into two over the session's life, and the chip must
 * not overstate that.
 *
 * Expanded it lists only what this session touched. The repository's remaining
 * worktrees stay out: with many open, an inventory drowns the answer to "what is
 * this conversation doing".
 */
export function ComposerWorktreeChip({ messages, workspacePath }: ComposerWorktreeChipProps) {
  const { t } = useTranslation();
  const [evidence, setEvidence] = useState<SessionWorkspaceEvidence | null>(null);
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const popoverId = useId();

  const request = useMemo(() => {
    const summary = summarizeSessionFileChanges(messages, workspacePath);
    return summary.files
      .filter((file) => file.root === "external")
      .map((file) => ({ path: file.path, additions: file.additions, deletions: file.deletions }));
  }, [messages, workspacePath]);

  // A stable key keeps the effect from firing on every render: only a change in
  // the set of written paths can change the answer.
  const requestKey = useMemo(
    () => JSON.stringify([workspacePath ?? "", request.map((entry) => entry.path)]),
    [request, workspacePath],
  );

  useEffect(() => {
    let cancelled = false;
    if (!request.length && !workspacePath) {
      setEvidence(null);
      return () => {
        cancelled = true;
      };
    }
    void api
      .sessionWorkspaceEvidence({ touched: request, startupPath: workspacePath })
      .then((result) => {
        if (!cancelled) setEvidence(result);
      })
      .catch(() => {
        if (!cancelled) setEvidence(null);
      });
    return () => {
      cancelled = true;
    };
    // request is captured through requestKey; listing it would refire per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);

  const current = evidence?.worktrees[0];
  const others = evidence?.worktrees.slice(1) ?? [];

  const clearClose = useCallback(() => {
    if (closeTimer.current !== undefined) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
    }
  }, []);

  // Hover closes on a short delay so the pointer can cross the gap between the
  // chip and the popover without it vanishing mid-travel.
  const scheduleClose = useCallback(() => {
    clearClose();
    closeTimer.current = window.setTimeout(() => setOpen(false), 120);
  }, [clearClose]);

  useEffect(() => clearClose, [clearClose]);

  if (!evidence) return null;

  const startupMounted =
    evidence.startupKind === "project" || evidence.startupKind === "worktree";
  // The worktree to name when the session has not written anything yet. A launch
  // directory is usually a subdirectory of the checkout, so prefer the root.
  const startupWorktree = evidence.startupWorktreePath ?? workspacePath;
  if (!current && !startupWorktree) return null;

  const label = current
    ? currentName(current.path)
    : startupWorktree
      ? currentName(startupWorktree)
      : t("chat.worktree.nonProject", { defaultValue: "非项目" });
  const missing = current ? !current.present : evidence.startupKind === "missing";
  // The footer explains a launch directory that has nothing to do with Git. Once
  // the block above already names that path, repeating it is noise.
  const showStartupFooter = !current && !startupMounted;

  return (
    <div
      className={`composer-worktree${open ? " is-open" : ""}`}
      onMouseEnter={() => {
        clearClose();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") setOpen(false);
      }}
    >
      <button
        type="button"
        className={`composer-worktree-chip${missing ? " is-broken" : ""}${!current && !startupWorktree ? " is-faint" : ""}`}
        aria-expanded={open}
        aria-controls={popoverId}
        onFocus={() => {
          clearClose();
          setOpen(true);
        }}
        onClick={() => setOpen((value) => !value)}
      >
        {/* 14px, the size the sidebar uses for its branch mark. At 13px the
            narrow strokes and the two small circles read as a smudge rather
            than as the icon, which is what "not fully drawn" looked like. */}
        {missing ? <AlertGlyph /> : <IconBranchLine size={14} aria-hidden />}
        <span className="composer-worktree-name">{label}</span>
        {others.length > 0 && <span className="composer-worktree-more">+{others.length}</span>}
        <IconChevronDown size={15} aria-hidden className="composer-worktree-caret" />
      </button>

      <div className="composer-worktree-popover" id={popoverId} role="group">
        {current ? (
          <>
            <span className="composer-worktree-label">
              {t("chat.worktree.editing", { defaultValue: "正在改" })}
            </span>
            <div className="composer-worktree-current">
              <div className="composer-worktree-current-name">
                {currentName(current.path)}
                {/* The worktree name and the branch are usually the same words
                    (`feat/x` worktree on `feat/x`), so the branch alone added a
                    repetition. Push state is the part that is not visible
                    anywhere else, and it disappears until the branch tracks
                    something. */}
                {current.upstream ? (
                  <span className="composer-worktree-track">
                    {current.ahead ? <span className="is-ahead">{`↑${current.ahead}`}</span> : null}
                    {current.behind ? <span className="is-behind">{`↓${current.behind}`}</span> : null}
                    {!current.ahead && !current.behind ? (
                      <span className="is-synced">{t("chat.worktree.synced", { defaultValue: "已同步" })}</span>
                    ) : null}
                  </span>
                ) : (
                  <span className="composer-worktree-track is-local">
                    {t("chat.worktree.localOnly", { defaultValue: "仅本地" })}
                  </span>
                )}
              </div>
              {/* The path is long and constant while you work, so it stays out of
                  the way until the row is hovered. It is still the fastest way to
                  tell two same-named worktrees apart. */}
              <span className={`composer-worktree-path${current.present ? "" : " is-broken"}`}>
                {current.path}
              </span>
              <div className="composer-worktree-meta">
                <span>{t("chat.worktree.files", { count: current.files, defaultValue: "{{count}} 个文件" })}</span>
                <span className="diff-count-add">{`+${current.additions}`}</span>
                <span className="diff-count-del">{`−${current.deletions}`}</span>
              </div>
            </div>
          </>
        ) : startupWorktree ? (
          <>
            <span className="composer-worktree-label">
              {t("chat.worktree.launchedFrom", { defaultValue: "启动自" })}
            </span>
            <div className="composer-worktree-current">
              <div className="composer-worktree-current-name">
                {currentName(startupWorktree)}
                <span className="composer-worktree-track is-local">
                  {evidence.startupBranch ?? (evidence.startupHead ? evidence.startupHead.slice(0, 7) : "")}
                </span>
              </div>
              <span className="composer-worktree-path">{startupWorktree}</span>
              <div className="composer-worktree-meta">
                <span>{t("chat.worktree.noEdits", { defaultValue: "本会话还没改文件" })}</span>
              </div>
            </div>
          </>
        ) : null}

        {others.length > 0 ? (
          <>
            <span className="composer-worktree-label is-separated">
              {t("chat.worktree.alsoTouched", { count: others.length, defaultValue: "本会话还动过 · {{count}}" })}
            </span>
            <ul className="composer-worktree-list">
              {others.map((entry) => (
                <li className="composer-worktree-row" key={entry.path}>
                  <span className="composer-worktree-mark">○</span>
                  <span className="composer-worktree-row-name">{currentName(entry.path)}</span>
                  <span className="diff-count-add">{`+${entry.additions}`}</span>
                  <span className="diff-count-del">{`−${entry.deletions}`}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {showStartupFooter ? (
          <p className="composer-worktree-note">
            {t("chat.worktree.nonProjectStart", { defaultValue: "非项目启动" })}
            {" · "}
            <span className="composer-worktree-note-path">{evidence.startupPath ?? "—"}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Last path segment, which is what identifies a worktree at a glance. */
function currentName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function AlertGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.8v4.6" />
      <circle cx="12" cy="15.9" r=".75" fill="currentColor" stroke="none" />
    </svg>
  );
}
