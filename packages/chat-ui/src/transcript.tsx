export { ProviderReconnectView } from "./provider-reconnect.js";
import { Activity, memo, useEffect, useState, type ReactNode, type Ref, type ComponentPropsWithRef } from "react";
export { SharedChatView } from "./shared-chat-view.js";
export { QuestionCard, DecisionReceipt, type DecisionReceiptProps } from "./question-card.js";
export { Button } from "./button.js";
export { ToolActionIcon } from "./tool-action-icon.js";
export { QueuedPromptList, QueuedPromptRow, QueuedPromptActionIcon } from "./queued-prompts.js";
export * from "./tool-display.js";
export { ThinkingPreview, latestThinkingPreviewLine } from "./thinking-preview.js";
export { ThinkingRowView } from "./thinking-row.js";
export * from "./subagent-topology.js";
export { SubagentTopologyView } from "./subagent-topology-view.js";
export { isToolRunning, type ToolLifecycle } from "./tool-lifecycle.js";
export type Translate = (key: string, options?: Record<string, unknown>) => string;
type DivProps = ComponentPropsWithRef<"div"> & { [key: `data-${string}`]: string | undefined };
/** Sent images occupy their own row above the text bubble on every host. */
export function MessageImageRow({ children, ...props }: ComponentPropsWithRef<"div">) {
 return <div {...props} className="message-attachments message-user-images" role="list">{children}</div>;
}
/** Desktop DOM is authoritative. Slots preserve native rendering/menus without platform imports. */
export function MessageFrame({ rowProps, bubbleProps, showBubble = true, content, actions, before }: {
 rowProps: DivProps; bubbleProps?: DivProps; showBubble?: boolean; content: ReactNode; actions?: ReactNode; before?: ReactNode;
}) {
 return <div {...rowProps}><div className="message-col">{before}{showBubble ? <div className="message-line"><div className="message-bubble" {...bubbleProps}>{content}</div></div> : null}{actions}</div></div>;
}

const RetainedActivityChildren = memo(function RetainedActivityChildren({ children }: {
  visible: boolean; children: ReactNode;
}) { return children; }, (previous, next) =>
  (!previous.visible && !next.visible) ||
  (previous.visible === next.visible && previous.children === next.children));

/** A collapsed header must not mount every tool in a long-running turn.
 * After first use, Activity preserves disclosure state but releases effects and
 * hides layout. Keep children visible for the existing 180ms closing transition,
 * then freeze their props until reopened; the header still receives live status.
 */
function ActivityDetails({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(open);
  if (open && !mounted) setMounted(true);
  const visible = open || closing;
  useEffect(() => {
    if (open) { setClosing(true); return; }
    if (!closing) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setClosing(false);
      return;
    }
    const timer = window.setTimeout(() => setClosing(false), 180);
    return () => window.clearTimeout(timer);
  }, [open, closing]);
  return mounted ? <Activity mode={visible ? "visible" : "hidden"}>
    <RetainedActivityChildren visible={visible}>{children}</RetainedActivityChildren>
  </Activity> : null;
}

export function ActivityGroupView({ className, open, titleRef, detailsId, onToggle, thinking, header, children }: {
 className: string; open: boolean; titleRef?: Ref<HTMLButtonElement>; detailsId: string; onToggle(): void;
 thinking?: ReactNode; header: ReactNode; children: ReactNode;
}) {
 return <div className={className}>{thinking ? <div className="tool-activity-thinking-inline" role="status">{thinking}</div> : <>
   <button ref={titleRef} className="tool-activity-header" aria-expanded={open} aria-controls={detailsId} onClick={onToggle}>{header}</button>
   <div className="tool-activity-collapse" aria-hidden={!open} inert={!open}><div className="tool-activity-collapse-inner"><div className="tool-activity-body" id={detailsId}><ActivityDetails open={open}>{children}</ActivityDetails></div></div></div>
 </>}</div>;
}
export function PermissionCardView({ permission, risk, queued = 0, t, workspace, prompt, details, countdown, actions }: {
  permission: { agentName?: string; reason?: string }; risk: "low" | "medium" | "high";
  queued?: number; t: Translate; workspace?: string; prompt: ReactNode; details?: ReactNode; countdown: ReactNode; actions: ReactNode;
}) {
  return (
    <section
      className={`permission-card chat-ui risk-${risk}`}
      role="region"
      aria-label={t("permission.title")}
    >
      <div className="permission-card-head">
        <span className="permission-card-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3l7 3v5c0 4.5-2.9 8.2-7 10-4.1-1.8-7-5.5-7-10V6l7-3z" />
            <path d="M12 9v4" />
            <circle cx="12" cy="16.5" r=".6" fill="currentColor" />
          </svg>
        </span>
        <div className="permission-card-heading">
          <div className="permission-card-eyebrow">
            <span className="permission-card-title" role="status" aria-live="polite">
              {t("permission.title")}
            </span>
            <span className={`permission-risk risk-${risk}`}>
              {t(`permission.risk.${risk}`)}
            </span>
          </div>
          <div className="permission-card-prompt">{prompt}</div>
        </div>
        {queued > 0 ? (
          <span className="permission-card-queued">
            {t("permission.queuedChip", { count: queued, defaultValue: `Queue +${queued}` })}
          </span>
        ) : null}
      </div>
      {permission.agentName ? (
        <div className="permission-card-agent">
          {t("permission.fromSubagent", { agent: permission.agentName })}
        </div>
      ) : null}
      {permission.reason ? (
        <div className="permission-card-reason">{permission.reason}</div>
      ) : null}
      {Boolean(details) ? (
        <div className="permission-card-args">
          {details}
        </div>
      ) : null}
      <div className="permission-card-foot">
        <div className="permission-card-meta">
          <span className="permission-card-workspace" title={workspace}>
            {t("permission.workspace", {
              workspace: workspace || t("permission.temporarySession"),
            })}
          </span>
          <span className="permission-card-timer" role="timer">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="8.5" />
              <path d="M12 7.5V12l3 2" />
            </svg>
            {countdown}
          </span>
        </div>
        <div className="permission-card-actions">{actions}</div>
      </div>
    </section>
  );
}
export function TurnProcessView({ sectionRef, titleRef, processOpen, isActive, hasPersistentRows = false, runtimePhase, showHeader = true, hasBody, hasInlineMessages = false, detailsId, onToggle, label, caret, children }: {
 sectionRef?: Ref<HTMLElement>; titleRef?: Ref<HTMLButtonElement>; processOpen: boolean; isActive: boolean;
 hasPersistentRows?: boolean; runtimePhase?: ReactNode; showHeader?: boolean; hasBody: boolean; hasInlineMessages?: boolean;
 detailsId: string; onToggle(): void; label: ReactNode; caret?: ReactNode; children?: ReactNode;
}) {
  return (
    <section
      ref={sectionRef}
      className={`turn-process${processOpen ? " open" : ""}${isActive ? " active" : ""}${hasPersistentRows ? " has-persistent-rows" : ""}`}
      // This flag describes only the outer, persistent runtime slot. A
      // transient process phase can exist inside the disclosure without
      // reserving a second row beside the clock while the disclosure is shut.
      data-phase-empty={runtimePhase ? undefined : "true"}
    >
      {showHeader ? (
        <button type="button" ref={titleRef} className="tool-activity-header"
          aria-expanded={hasBody && !isActive ? processOpen : undefined}
          aria-controls={hasBody && !isActive ? detailsId : undefined}
          // A running turn owns its own disclosure: the summary updates in place
          // while rows stream in, and a click there can only fold a list that is
          // still being written. Hand the control back once the turn settles.
          disabled={!hasBody || isActive}
          onClick={onToggle}>
          {label}
          {hasBody && !isActive ? (
            <span className="tool-activity-caret" aria-hidden>{caret}</span>
          ) : null}
        </button>
      ) : null}
      {/* Individual process chunks collapse, never interleaved user steering. */}
      {hasBody || hasInlineMessages ? (
        <div id={detailsId} className="turn-process-body">
          {children}
        </div>
      ) : null}
      {/* The live phase trails the work it describes instead of sitting under
          the elapsed clock: a reconnect is the newest event in the turn, so it
          belongs after the last thinking/tool row the reader can see. It stays
          a direct child so the empty-slot rules in chat-shell.css still own its
          height and its 4px pull. */}
      <div
        className="transcript-runtime-phase turn-process-runtime-phase"
        data-phase-empty={runtimePhase ? undefined : "true"}
        aria-live="polite"
        aria-hidden={!runtimePhase}
      >
        {runtimePhase}
      </div>
    </section>
  );
}

export function ToolRowView({ header, details, detailsId, children, ...props }: DivProps & { header: ReactNode; details?: ReactNode; detailsId: string }) {
 return <div {...props}>{header}{details ? <div className="tool-row-body" id={detailsId}>{details}</div> : null}{children}</div>;
}
