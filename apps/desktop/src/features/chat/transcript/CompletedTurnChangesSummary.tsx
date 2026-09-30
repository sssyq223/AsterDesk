import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import type { AssistantTurnEntry } from "../../../lib/assistant-turns";
import { summarizeSessionFileChanges } from "../../../lib/workspace-review";

export function CompletedTurnChangesSummary({
  entry,
  workspacePath,
  visible,
}: {
  entry: AssistantTurnEntry;
  workspacePath?: string;
  visible: boolean;
}) {
  const messages = useMemo<UiMessage[]>(
    () => entry.parts.flatMap((part) =>
      part.kind === "message"
        ? [part.message]
        : part.kind === "activity"
          ? part.items.map((item) => item.message)
          : [],
    ),
    [entry.parts],
  );
  const summary = useMemo(
    () => visible ? summarizeSessionFileChanges(messages, workspacePath) : null,
    [messages, visible, workspacePath],
  );

  if (!summary || summary.fileCount === 0) return null;
  return <CompletedChangesCard summary={summary} />;
}

function CompletedChangesCard({ summary }: {
  summary: ReturnType<typeof summarizeSessionFileChanges>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const label = t("chat.composerChanges.files", { fileCount: summary.fileCount });
  const visibleFiles = open ? summary.files : summary.files.slice(0, 3);

  return (
    <section className="transcript-completed-changes is-compact" aria-label={label}>
      <div className="transcript-completed-changes-header">
        <div className="transcript-completed-changes-heading" aria-live="polite" aria-atomic="true">
          <span className="transcript-completed-changes-label">{label}</span>
          <span className="transcript-completed-changes-totals">
            {summary.hasTextChanges ? (
              <LineCounts additions={summary.additions} deletions={summary.deletions} />
            ) : null}
            {summary.countsIncomplete ? (
              <span className="composer-changes-incomplete">{t("chat.composerChanges.incomplete")}</span>
            ) : null}
          </span>
        </div>
      </div>
      <ul className="transcript-completed-changes-files" id={listId}>
        {visibleFiles.map((file) => (
          <li key={file.key} className="transcript-completed-changes-file">
            <span className="transcript-completed-changes-path" title={file.path}>{file.path}</span>
            {/* One cell per column so the list's grid can line every row up. Both
                scope labels share this cell: a file can be external and binary. */}
            <span className="transcript-completed-changes-scope">
              {file.root === "external" ? (
                <span className="composer-changes-binary">{t("chat.composerChanges.external")}</span>
              ) : null}
              {file.binary ? (
                <span className="composer-changes-binary">{t("chat.composerChanges.binary")}</span>
              ) : null}
            </span>
            {file.hasTextChanges ? (
              <LineCounts additions={file.additions} deletions={file.deletions} />
            ) : null}
          </li>
        ))}
      </ul>
      {summary.fileCount > 3 ? (
        <button
          type="button"
          className="transcript-completed-changes-more"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((value) => !value)}
        >
          {t(open ? "chat.composerChanges.showLess" : "chat.composerChanges.showMore", {
            count: summary.fileCount - 3,
          })}
        </button>
      ) : null}
    </section>
  );
}

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="diff-counts">
      <span className="diff-count-add">+{additions}</span>
      <span className="diff-count-del">−{deletions}</span>
    </span>
  );
}
