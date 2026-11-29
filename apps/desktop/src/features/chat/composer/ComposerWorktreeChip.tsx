import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionTouchedPath, SessionWorkspaceEvidence, SessionWorktreeEvidence } from "@asterdesk/shared";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import { IconBranchLine, IconChevronDown } from "../../../components/icons";
import { summarizeSessionFileChanges } from "../../../lib/workspace-review";

// Renderer-owned, bounded observations survive the home/docked Composer remount.
// Keys include the session and launch directory; paths alone are never owners.
const observedSessions = new Map<string, SessionWorkspaceEvidence>();
const MAX_OBSERVED_SESSIONS = 32;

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
  const sessionId = useAppStore((state) => state.activeSessionId);
  const selectingSessionId = useAppStore((state) => state.selectingSessionId);
  const history = useAppStore((state) => sessionId ? state.sessionHistory[sessionId] : undefined);
  // No reset generation is published. Only a settled, complete empty range
  // proves that old file evidence is gone; loading/partial pages do not.
  const historyIsComplete = !selectingSessionId &&
    history?.messageStart === 0 && history.hasMoreBefore === false;
  const historyIsEmpty = historyIsComplete && messages.length === 0;
  const scope = JSON.stringify([sessionId, workspacePath]);
  const [resolved, setResolved] = useState<{ scope: string; evidence: SessionWorkspaceEvidence } | null>(null);
  const evidence = !selectingSessionId && resolved?.scope === scope &&
    !(historyIsEmpty && resolved.evidence.worktrees.length) ? resolved.evidence : null;
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const popoverId = useId();

  const request = useMemo(() => {
    const summary = summarizeSessionFileChanges(messages, workspacePath);
    const paths = new Map<string, SessionTouchedPath>();
    for (const file of summary.files) {
      let path = file.path;
      if (!absolutePath(path)) {
        // Only explicit workspace-relative results have a trustworthy base.
        if (file.root !== "workspace" || !workspacePath || !absolutePath(workspacePath)) continue;
        path = normalizedPath(workspacePath + "/" + path);
        if (!containsPath(workspacePath, path)) continue;
      }
      const key = pathKey(path);
      const previous = paths.get(key);
      paths.delete(key);
      paths.set(key, {
        path,
        additions: (previous?.additions ?? 0) + file.additions,
        deletions: (previous?.deletions ?? 0) + file.deletions,
      });
    }
    return [...paths.values()];
  }, [messages, workspacePath]);

  // Counts can change on the same path. A completed shell operation can also
  // remove a worktree without changing the file summary; token streaming cannot.
  const requestKey = JSON.stringify([
    workspacePath, request,
    messages.filter((message) => message.role === "tool" && message.toolStatus === "success").map((message) => message.id),
  ]);

  useEffect(() => {
    let cancelled = false;
    if (historyIsEmpty) {
      observedSessions.delete(scope);
      setResolved(null);
    }
    if (selectingSessionId || (!request.length && !workspacePath)) {
      setResolved(null);
      return () => {
        cancelled = true;
      };
    }
    void api
      .sessionWorkspaceEvidence({ touched: request, startupPath: workspacePath })
      .then((result) => {
        if (cancelled) return;
        const previous = sessionId ? observedSessions.get(scope) : undefined;
        const next = retainObservedWorktrees(result, previous, request);
        if (sessionId) {
          // A partial projection can hide old writes. Retain their proven roots
          // for later pages, but render totals only from the current projection.
          // Complete history authoritatively removes observations no longer used.
          const currentRoots = new Set(next.worktrees.map((entry) => pathKey(entry.path)));
          const retained = historyIsComplete ? [] : (previous?.worktrees ?? [])
            .filter((entry) => !currentRoots.has(pathKey(entry.path)));
          observedSessions.delete(scope);
          observedSessions.set(scope, { ...next, worktrees: [...next.worktrees, ...retained] });
          if (observedSessions.size > MAX_OBSERVED_SESSIONS) {
            const oldest = observedSessions.keys().next().value;
            if (oldest !== undefined) observedSessions.delete(oldest);
          }
        }
        setResolved({ scope, evidence: next });
      })
      .catch(() => {
        if (!cancelled) setResolved((current) => current?.scope === scope ? current : null);
      });
    return () => {
      cancelled = true;
    };
    // request is captured through requestKey; listing it would refire per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, scope, selectingSessionId, historyIsComplete, historyIsEmpty, open]);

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
        {/* 15px: the rail's two nodes sit 12 units apart on a 24 grid, so at 15px
            they are far enough from sub-pixel centres to stay round. */}
        {missing ? <AlertGlyph /> : <IconBranchLine size={15} aria-hidden />}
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
              {/* No leading dot: the row already sits under "本会话还动过", and a
                  bullet in its own 26px track pushed the name a whole column away
                  from the left edge for no information. Only a broken tree keeps a
                  glyph, because that state is not visible anywhere else. */}
              {others.map((entry) => (
                <li className="composer-worktree-row" key={entry.path}>
                  <span className={"composer-worktree-row-name" + (entry.present ? "" : " is-broken")}>
                    {entry.present ? null : <AlertGlyph />}
                    <span className="composer-worktree-row-label">{currentName(entry.path)}</span>
                  </span>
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

/** Canonical comparison only; these paths never authorize filesystem access. */
function normalizedPath(path: string): string {
  const slashes = path.replace(/\\/g, "/");
  const prefix = slashes.startsWith("//") ? "//" : slashes.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of slashes.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return prefix + parts.join("/");
}

function absolutePath(path: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(path);
}

function pathKey(path: string): string {
  const normalized = normalizedPath(path);
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function containsPath(root: string, path: string): boolean {
  const base = pathKey(root).replace(/\/$/, "");
  const candidate = pathKey(path);
  return candidate === base || candidate.startsWith(base + "/");
}

function retainObservedWorktrees(
  fresh: SessionWorkspaceEvidence,
  previous: SessionWorkspaceEvidence | undefined,
  touched: SessionTouchedPath[],
): SessionWorkspaceEvidence {
  const candidates = [...fresh.worktrees, ...(previous?.worktrees ?? [])]
    .sort((left, right) => pathKey(right.path).length - pathKey(left.path).length);
  const groups = new Map<string, SessionWorktreeEvidence & { recency: number }>();
  for (const [recency, file] of touched.entries()) {
    const owner = candidates.find((entry) => containsPath(entry.path, file.path));
    if (!owner) continue;
    const key = pathKey(owner.path);
    let group = groups.get(key);
    if (!group) {
      const current = fresh.worktrees.find((entry) => pathKey(entry.path) === key);
      group = { ...owner, present: current?.present ?? false, files: 0, additions: 0, deletions: 0, recency };
      if (!group.present) {
        delete group.upstream;
        delete group.ahead;
        delete group.behind;
      }
      groups.set(key, group);
    }
    group.files += 1;
    group.additions += file.additions;
    group.deletions += file.deletions;
    group.recency = recency;
  }
  return {
    ...fresh,
    worktrees: [...groups.values()]
      .sort((left, right) => Number(right.present) - Number(left.present) || right.recency - left.recency)
      .map(({ recency: _recency, ...entry }) => entry),
  };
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
