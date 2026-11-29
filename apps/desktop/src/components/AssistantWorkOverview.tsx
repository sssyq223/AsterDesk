import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, CircleHelp, Layers, LoaderCircle, MessageSquare, PauseCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { scheduleBoundedCollaborationRead } from "../lib/assistant-work-links";
import {
  buildAssistantWorkOverview,
  createAssistantFollowUpPrefill,
  type AssistantWorkOverviewItem,
  type AssistantWorkOverviewState,
} from "../lib/assistant-work-overview";
import { useAppStore } from "../stores/app-store";
import { Button } from "./ui";
import "./assistant-work-overview.css";

const STATE_LABEL_KEYS: Record<AssistantWorkOverviewState, string> = {
  waiting_permission: "sessionCollaboration.statusPermission",
  running: "sessionCollaboration.statusRunning",
  queued: "sessionCollaboration.statusQueued",
  retrying: "sessionCollaboration.statusRetrying",
  returned: "sessionCollaboration.statusReturned",
  paused: "sessionCollaboration.statusPaused",
  failed: "sessionCollaboration.statusFailed",
  cancelled: "sessionCollaboration.statusCancelled",
  interrupted: "sessionCollaboration.statusInterrupted",
  unknown: "sessionCollaboration.statusReceiptUnknown",
};

function OverviewOverlayGuard() {
  useBlockingOverlay();
  return null;
}

function StatusIcon({ state }: { state: AssistantWorkOverviewState }) {
  const active = state === "running" || state === "queued" || state === "retrying";
  if (state === "paused") return <PauseCircle size={15} aria-hidden="true" />;
  if (state === "returned") return <MessageSquare size={15} aria-hidden="true" />;
  if (active) return <LoaderCircle size={15} className="assistant-work-spinner" aria-hidden="true" />;
  if (state === "unknown") return <CircleHelp size={15} aria-hidden="true" />;
  return <CircleAlert size={15} aria-hidden="true" />;
}

export function AssistantWorkOverview({
  sessionId,
  onOpenPanel,
}: {
  sessionId: string;
  onOpenPanel?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [summaries, setSummaries] = useState<Record<string, SessionCollaborationSummary>>({});
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});
  const [actionError, setActionError] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const messages = useAppStore((s) =>
    s.activeSessionId === sessionId ? s.messages : s.retainedTranscripts[sessionId],
  );
  const sessions = useAppStore((s) => s.sessions);
  const runningSessions = useAppStore((s) => s.runningSessions);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);

  const overview = useMemo(
    () =>
      buildAssistantWorkOverview({
        messages,
        sessions,
        runningSessions,
        pendingPermissions,
        summaries,
      }),
    [messages, sessions, runningSessions, pendingPermissions, summaries],
  );

  const itemsRef = useRef<AssistantWorkOverviewItem[]>(overview.items);
  itemsRef.current = overview.items;

  useEffect(() => {
    setOpen(false);
    setSummaries({});
    setActionError("");
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;
    let disposed = false;

    const refresh = (onlyActive: boolean) => {
      if (disposed || document.visibilityState === "hidden") return;
      const targets = itemsRef.current.filter(
        (item) => item.sessionExists && (!onlyActive || item.isActive || item.state === "unknown"),
      );
      for (const item of targets) {
        void scheduleBoundedCollaborationRead(() =>
          api.getSessionCollaboration(item.sessionId, item.messageId),
        )
          .then((summary) => {
            if (disposed) return;
            setSummaries((prev) => ({ ...prev, [item.messageId]: summary }));
          })
          .catch(() => {
            /* Keep live store state if an individual receipt is unavailable. */
          });
      }
    };

    refresh(false);
    const timer = setInterval(() => refresh(true), 4_000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [open, sessionId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  if (overview.total === 0) return null;

  const triggerLabel =
    overview.waitingPermission > 0 && overview.running > 0
      ? t("sessionCollaboration.overviewTriggerApproval", {
          approval: overview.waitingPermission,
          running: overview.running,
        })
      : overview.waitingPermission > 0
        ? t("sessionCollaboration.overviewTriggerApprovalOnly", {
            count: overview.waitingPermission,
          })
        : overview.running > 0
          ? t("sessionCollaboration.overviewTriggerRunning", { count: overview.running })
          : t("sessionCollaboration.overviewTriggerRecent", { count: overview.total });

  const triggerTone =
    overview.waitingPermission > 0 ? "warning" : overview.running > 0 ? "active" : "idle";

  const handleOpenSession = (targetSessionId: string) => {
    setActionError("");
    void useAppStore
      .getState()
      .selectSession(targetSessionId)
      .then(() => {
        useAppStore.getState().setPage("chat");
        setOpen(false);
      })
      .catch(() => setActionError(t("sessionCollaboration.overviewOpenFailed")));
  };

  const handleStop = (item: AssistantWorkOverviewItem) => {
    if (stoppingIds[item.sessionId]) return;
    setActionError("");
    setStoppingIds((prev) => ({ ...prev, [item.sessionId]: true }));
    void useAppStore
      .getState()
      .abortSession(item.sessionId)
      .then(() =>
        scheduleBoundedCollaborationRead(() =>
          api.getSessionCollaboration(item.sessionId, item.messageId),
        ).then((summary) => {
          setSummaries((prev) => ({ ...prev, [item.messageId]: summary }));
        }).catch(() => {}),
      )
      .catch(() => setActionError(t("sessionCollaboration.overviewStopFailed")))
      .finally(() =>
        setStoppingIds((prev) => ({ ...prev, [item.sessionId]: false })),
      );
  };

  const handleFollowUp = (item: AssistantWorkOverviewItem) => {
    useAppStore.setState({
      composerPrefill: createAssistantFollowUpPrefill(
        sessionId,
        t("sessionCollaboration.followUpDraft", { name: item.title }),
      ),
    });
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="assistant-work-overview">
      {open && <OverviewOverlayGuard />}
      <button
        ref={triggerRef}
        type="button"
        className="assistant-work-overview-trigger"
        data-tone={triggerTone}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {overview.waitingPermission > 0 ? (
          <CircleAlert size={14} aria-hidden="true" />
        ) : overview.running > 0 ? (
          <span className="assistant-work-overview-dot" aria-hidden="true" />
        ) : (
          <Layers size={14} aria-hidden="true" />
        )}
        <span>{triggerLabel}</span>
      </button>

      {open && (
        <section
          className="assistant-work-overview-popover"
          role="dialog"
          aria-label={t("sessionCollaboration.overviewTitle")}
        >
          <header className="assistant-work-overview-header">
            <div className="assistant-work-overview-heading">
              <strong>{t("sessionCollaboration.overviewTitle")}</strong>
              <span className="assistant-work-overview-count">{overview.total}</span>
            </div>
            <div className="assistant-work-overview-header-actions">
              {onOpenPanel && (
                <button
                  type="button"
                  className="assistant-work-overview-link-btn"
                  onClick={() => {
                    setOpen(false);
                    onOpenPanel();
                  }}
                >
                  {t("sessionCollaboration.overviewManageTasks")}
                </button>
              )}
              <button
                type="button"
                className="assistant-work-overview-close"
                aria-label={t("common.close")}
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          </header>

          {actionError && (
            <p role="alert" className="assistant-work-overview-error">
              {actionError}
            </p>
          )}

          <div className="assistant-work-overview-list">
            {overview.items.map((item) => {
              const stopping = Boolean(stoppingIds[item.sessionId]);
              const stateLabel = t(STATE_LABEL_KEYS[item.state]);
              return (
                <article
                  key={item.messageId}
                  className="assistant-work-overview-row"
                  data-state={item.state}
                >
                  <div className="assistant-work-overview-row-main">
                    <div className="assistant-work-overview-row-title">
                      <StatusIcon state={item.state} />
                      <span title={item.title}>{item.title}</span>
                    </div>
                    <div className="assistant-work-overview-row-meta">
                      <span className="assistant-work-overview-chip">
                        {item.projectLabel ?? t("sessionCollaboration.overviewNonProject")}
                      </span>
                      {item.modelLabel && (
                        <span className="assistant-work-overview-chip">{item.modelLabel}</span>
                      )}
                      <span className="assistant-work-overview-status">{stateLabel}</span>
                    </div>
                  </div>
                  <div className="assistant-work-overview-row-actions">
                    {item.sessionExists && (
                      <Button
                        variant={item.state === "waiting_permission" ? "primary" : "secondary"}
                        onClick={() => handleOpenSession(item.sessionId)}
                      >
                        {t("sessionCollaboration.overviewOpenSession")}
                      </Button>
                    )}
                    {item.isActive && item.sessionExists && (
                      <Button
                        variant="secondary"
                        disabled={stopping}
                        aria-label={t("sessionCollaboration.stopWorkAria", { name: item.title })}
                        onClick={() => handleStop(item)}
                      >
                        {stopping
                          ? t("sessionCollaboration.stoppingWork")
                          : t("sessionCollaboration.stopWork")}
                      </Button>
                    )}
                    {item.sessionExists && (
                      <Button
                        variant="secondary"
                        aria-label={t("sessionCollaboration.followUpWorkAria", { name: item.title })}
                        onClick={() => handleFollowUp(item)}
                      >
                        {t("sessionCollaboration.followUpWork")}
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
