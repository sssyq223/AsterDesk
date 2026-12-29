import { useCallback, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { fileKindBadge, fileNameOf } from "../../../lib/file-kind";
import { toolWorkPanelTab } from "../../../lib/work-panel-tabs";
import { summarizeSessionFileChanges } from "../../../lib/workspace-review";
import { useAppStore } from "../../../stores/app-store";

/** Independent subscription: no draft, attachment or running state is involved. */
export function ComposerChangesSummary({ compact = false }: { compact?: boolean } = {}) {
  const messages = useAppStore((state) => state.messages);
  const isRunning = useAppStore((state) => state.isRunning &&
    !(state.activeSessionId && state.manualCompactions?.[state.activeSessionId]));
  const sessionId = useAppStore((state) => state.activeSessionId);
  const workspacePath = useAppStore((state) => state.workspace?.path);
  const selectingSessionId = useAppStore((state) => state.selectingSessionId);
  const openWorkPanelTabForSession = useAppStore((state) => state.openWorkPanelTabForSession);
  const currentTurnMessages = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "user" && !message.steering && !message.parentToolCallId) {
        return messages.slice(index + 1);
      }
    }
    return messages;
  }, [messages]);
  const summary = useMemo(
    () => isRunning ? summarizeSessionFileChanges(currentTurnMessages, workspacePath) : null,
    [currentTurnMessages, isRunning, workspacePath],
  );
  const onReview = useCallback(() => {
    const current = useAppStore.getState();
    if (!sessionId || !workspacePath || current.activeSessionId !== sessionId || current.selectingSessionId ||
        current.workspace?.path !== workspacePath) return;
    openWorkPanelTabForSession(sessionId, toolWorkPanelTab("review"));
  }, [sessionId, workspacePath, openWorkPanelTabForSession]);

  // Show only the live turn's edit evidence. Completed turns are represented by
  // their tool rows, not by a persistent aggregate under the composer.
  // The destination transcript paints its cached snapshot while details are
  // revalidated. Its changes bar must paint in that SAME commit so the dock
  // has its final height before reveal. Only suppress evidence while we still
  // belong to the outgoing session; onReview keeps its navigation guard.
  const leavingSession = selectingSessionId && selectingSessionId !== sessionId;
  if (!isRunning || !sessionId || leavingSession || !summary?.fileCount) return null;
  return <ChangesCard key={JSON.stringify([sessionId, workspacePath, compact])} summary={summary}
    onReview={onReview} canReview={!compact && !!workspacePath && summary.hasReview} compact={compact} />;
}

function ChangesCard({ summary, onReview, canReview, compact }: {
  summary: ReturnType<typeof summarizeSessionFileChanges>;
  onReview: () => void;
  canReview: boolean;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const label = t("chat.composerChanges.files", { fileCount: summary.fileCount });
  const scope = t("chat.composerChanges.scope");
  const historyNote = t("chat.composerChanges.historyNote");
  const openFileInPanel = useOpenChatFileRef();
  const visibleFiles = open ? summary.files : summary.files.slice(0, 3);
  return (
    <section className={`composer-changes-summary${compact ? " is-compact" : ""}`} aria-label={label}>
      <div className="composer-changes-header">
        <div className="composer-changes-heading" aria-live="polite" aria-atomic="true">
          <span className="composer-changes-label">{label}</span>
          <span className="composer-changes-totals">
            {summary.hasTextChanges ? (
              <LineCounts additions={summary.additions} deletions={summary.deletions} />
            ) : null}
            {summary.countsIncomplete ? (
              <span className="composer-changes-incomplete">{t("chat.composerChanges.incomplete")}</span>
            ) : null}
          </span>
        </div>
        {canReview ? <button type="button" className="composer-changes-review" onClick={onReview}>
          {t("chat.composerChanges.review")}
        </button> : null}
      </div>
      {compact ? (
        <div className="composer-changes-popover" role="group" aria-label={label}>
          <ul className="composer-changes-files">
            {summary.files.map((file) => (
              /* A row rather than a button wrapping one: the list shares a single
               * grid track set and every row is a subgrid, so an extra box would
               * break the column alignment that puts `+0` and `+8` on one edge. */
              <li
                key={file.key}
                className="composer-changes-file"
                role="button"
                tabIndex={0}
                aria-label={file.path}
                title={file.path}
                onClick={() => openFileInPanel(file.path)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  openFileInPanel(file.path);
                }}
              >
                <span className="composer-changes-kind" aria-hidden>{fileKindBadge(file.path)}</span>
                <span className="composer-changes-path">{fileNameOf(file.path)}</span>
                {file.hasTextChanges ? <LineCounts additions={file.additions} deletions={file.deletions} /> : null}
              </li>
            ))}
          </ul>
          {/* A footnote that must stay one line in the compact popover: a wrap
              made it taller than the five rows it is anchored to. The second
              sentence only qualifies the first, so compact keeps it in the
              tooltip; the wide card has the room and shows both. */}
          <p className="composer-changes-note" title={`${scope} ${historyNote}`}>
            {compact ? scope : `${scope} ${historyNote}`}
          </p>
        </div>
      ) : (
        <>
          <ul className="composer-changes-files" id={listId}>
            {visibleFiles.map((file) => (
              <li key={file.key} className="composer-changes-file">
                <span className="composer-changes-path" title={file.path}>{file.path}</span>
                <span className="composer-changes-scope">
                  {file.root === "external" ? <span className="composer-changes-binary">{t("chat.composerChanges.external")}</span> : null}
                  {file.binary ? <span className="composer-changes-binary">{t("chat.composerChanges.binary")}</span> : null}
                </span>
                {file.hasTextChanges ? <LineCounts additions={file.additions} deletions={file.deletions} /> : null}
              </li>
            ))}
          </ul>
          <p className="composer-changes-note">
            {scope} {historyNote}
          </p>
        </>
      )}
      {!compact && summary.fileCount > 3 ? <button type="button" className="composer-changes-more" aria-expanded={open} aria-controls={listId}
        onClick={() => setOpen(!open)}>
        {t(open ? "chat.composerChanges.showLess" : "chat.composerChanges.showMore", { count: summary.fileCount - 3 })}
      </button> : null}
    </section>
  );
}

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="diff-counts"><span className="diff-count-add">+{additions}</span><span className="diff-count-del">−{deletions}</span></span>;
}
