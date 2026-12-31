import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  formatCompactTokenCount,
  type AgentContextDiagnostics,
  type AgentStatus,
  type MessageUsage,
  type UiMessage,
} from "@asterdesk/shared";
import { useAppStore } from "../stores/app-store";
import { TooltipButton } from "./ui";
import {
  aggregateToolTokenUsage,
  calculateCacheRate,
  calculateContextUsage,
  calculateTokenRate,
  contextOccupancyTokens,
  contextUsageView,
  responseGenerationTokenCount,
  resolveContextUsageDisplay,
} from "../lib/context-usage";
import {
  placeContextInspector,
  type ContextInspectorPlacement,
} from "../lib/context-inspector-position";

const CONTEXT_RING_RADIUS = 9;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;

/** A different conversation must not animate from the previous one's capacity. */
export function ContextUsageInspector(props: Parameters<typeof SessionContextUsageInspector>[0]) {
  const sessionId = useAppStore((state) => state.activeSessionId);
  return <SessionContextUsageInspector key={sessionId ?? "home"} {...props} />;
}

export function SessionContextUsageInspector({
  usage,
  turnUsage,
  turnCacheRate,
  contextWindow,
  contextTokens,
  contextUsageState,
  contextImageCount,
  tools,
  responseDurationMs,
  responseGenerationTokens,
  responseOutputEstimated = false,
  contextDiagnostics,
  sessionId,
}: {
  sessionId?: string | null;
  usage?: MessageUsage;
  turnUsage?: MessageUsage;
  turnCacheRate?: number;
  contextWindow: number;
  /** Confirmed display occupancy, never the internal compaction budget. */
  contextTokens?: number;
  contextUsageState?: AgentStatus["contextUsageState"];
  contextImageCount?: number;
  contextDiagnostics?: AgentContextDiagnostics;
  tools: UiMessage[];
  responseDurationMs?: number;
  responseGenerationTokens?: number;
  responseOutputEstimated?: boolean;
}) {
  const { t } = useTranslation();
  const panelId = useId();
  // The transcript shows one row per compaction; the inspector adds what those
  // rows cannot — how much of the model context the newest summary occupies.
  const compaction = useAppStore((state) =>
    (sessionId === undefined ? state.activeSessionId : sessionId)
      ? state.sessionCompactions[(sessionId === undefined ? state.activeSessionId : sessionId)!]?.findLast(mark => !mark.phase)
      : undefined,
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [popoverPosition, setPopoverPosition] =
    useState<ContextInspectorPlacement | null>(null);
  const contextKnown = typeof contextTokens === "number" && Number.isFinite(contextTokens) && contextTokens >= 0;
  const awaitingUsage = contextUsageState === "awaiting";
  // Do not let calculateContextUsage fall back to provider request usage.
  // The empty usage below is only an input to ring geometry; missing request
  // accounting remains unavailable in every visible provider/turn field.
  const context = calculateContextUsage(usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, contextWindow, contextKnown ? contextTokens : 0);
  const unavailable = t("chat.usageThroughputUnavailable");
  const imagesKnown = typeof contextImageCount === "number" && Number.isSafeInteger(contextImageCount) && contextImageCount >= 0;
  // The display preference flips the leading figure only; capacity colors
  // still follow remaining space so the warning state keeps one meaning.
  const usageDisplay = useAppStore((state) =>
    resolveContextUsageDisplay(state.settings?.contextUsageDisplay),
  );
  const display = contextUsageView(context, usageDisplay);
  // Occupancy, turn total, and provider cache/input/output are the last
  // model request. Summing every tool-loop call inflates cache read past
  // the window (OpenCode last-message accounting).
  const turnTotal = usage ? contextOccupancyTokens(usage) : undefined;
  const generationTokens = responseGenerationTokens ??
    (turnUsage ? responseGenerationTokenCount(turnUsage) : undefined);
  const throughput = generationTokens === undefined
    ? undefined : calculateTokenRate(generationTokens, responseDurationMs);
  const cacheRate = usage
    ? calculateCacheRate(usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens) : undefined;
  const toolRows = aggregateToolTokenUsage(tools);
  const toolTotal = toolRows.reduce(
    (total, row) => total + row.totalTokens,
    0,
  );
  const level =
    !contextKnown ? "comfortable" : context.remainingPercent <= 10
      ? "critical"
      : context.remainingPercent <= 25
        ? "warning"
        : "comfortable";
  // One accessible sentence serves both display modes: the localized `state`
  // phrase carries "remaining"/"used", so the key stays literal for the
  // tooltip contract while `percent`/`count` stay numeric.
  const ariaArguments = {
    percent: display.percent,
    count: formatCompactTokenCount(display.tokens),
    state:
      display.display === "used"
        ? t("chat.usageContextAriaUsed")
        : t("chat.usageContextAriaRemaining"),
  };
  const contextLabel = contextKnown ? t("chat.usageContextAria", ariaArguments) : `${t("chat.usageContextLabel")} ${unavailable}`;
  const accessibleLabel = awaitingUsage
    ? `${t("chat.usageContextBeforeCompaction")}: ${contextLabel}. ${t("chat.usageContextAwaiting")}`
    : contextLabel;

  const closeInspector = useCallback(() => {
    setOpen(false);
    setPopoverPosition(null);
  }, []);

  // The panel is click-toggled rather than hover-opened: reading the token
  // breakdown takes long enough that a pointer leaving the trigger should not
  // dismiss it.
  const toggleInspector = useCallback(() => {
    setOpen((previous) => {
      if (previous) setPopoverPosition(null);
      return !previous;
    });
  }, []);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;

    const triggerRect = trigger.getBoundingClientRect();
    const triggerVisible =
      triggerRect.bottom > 0 && triggerRect.top < window.innerHeight;
    if (!triggerVisible) {
      setOpen(false);
      setPopoverPosition(null);
      return;
    }
    const popoverRect = popover.getBoundingClientRect();
    // Clamp against the conversation pane rather than the viewport: the pane
    // ends where the work panel begins, and the panel's native browser/plugin
    // surfaces composite above every renderer layer, so whatever part of the
    // popover crosses that edge is covered whatever z-index it carries (D357).
    const paneRect = trigger.closest(".main-pane")?.getBoundingClientRect();
    const placement = placeContextInspector({
      trigger: {
        left: triggerRect.left,
        top: triggerRect.top,
        bottom: triggerRect.bottom,
      },
      popover: { width: popoverRect.width, height: popoverRect.height },
      pane: paneRect ? { left: paneRect.left, right: paneRect.right } : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    if (!placement) {
      setOpen(false);
      setPopoverPosition(null);
      return;
    }

    setPopoverPosition((previous) =>
      previous?.top === placement.top &&
      previous.left === placement.left &&
      previous.maxWidth === placement.maxWidth
        ? previous
        : placement,
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(updatePopoverPosition);
    return () => window.cancelAnimationFrame(frame);
  }, [
    compaction,
    context.usedTokens,
    contextTokens,
    contextUsageState,
    contextImageCount,
    open,
    toolRows.length,
    toolTotal,
    turnTotal,
    throughput,
    updatePopoverPosition,
  ]);

  useEffect(() => {
    if (!open) return;
    const handleViewportChange = () => updatePopoverPosition();
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open || !popoverRef.current || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updatePopoverPosition);
    observer.observe(popoverRef.current);
    return () => observer.disconnect();
  }, [open, updatePopoverPosition]);

  // Sidebar toggle/resize, work-panel open/resize, and the panel's entrance
  // animation all move the pane's right edge without emitting a window resize
  // or a scroll event (#246). A stale clamp would leave part of the popover
  // under the panel's native surfaces, so the open popover observes the pane
  // and re-runs placement whenever its box changes.
  useEffect(() => {
    if (!open || typeof ResizeObserver === "undefined") return;
    const pane = triggerRef.current?.closest(".main-pane");
    if (!pane) return;
    const observer = new ResizeObserver(updatePopoverPosition);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      closeInspector();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeInspector();
      triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [closeInspector, open]);

  const popover = open ? (
    <div
      ref={popoverRef}
      className={`context-inspector-popover${popoverPosition ? " is-open" : ""}`}
      id={panelId}
      role="dialog"
      aria-label={t("chat.usageContextLabel")}
      style={
        popoverPosition
          ? {
              top: `${popoverPosition.top}px`,
              left: `${popoverPosition.left}px`,
              maxWidth: `${popoverPosition.maxWidth}px`,
            }
          : undefined
      }
    >
      <div className="context-inspector-heading">
        <strong className="context-inspector-heading-value">
          {!contextKnown ? t("chat.usageContextLabel") : display.display === "used"
            ? t("chat.usageContextSpent", {
                count: formatCompactTokenCount(display.tokens),
              })
            : t("chat.usageContextLeft", {
                count: formatCompactTokenCount(display.tokens),
              })}
        </strong>
        <strong className="context-inspector-heading-percent">
          {contextKnown ? `${display.percent}%` : unavailable}
        </strong>
      </div>
      {awaitingUsage ? (
        <div className="context-inspector-summary-row" role="status">
          <strong>{t("chat.usageContextBeforeCompaction")}</strong>
          <span>{t("chat.usageContextAwaiting")}</span>
        </div>
      ) : null}
      <div className="context-inspector-window">
        <span>{t("chat.usageContextWindow")}</span>
        <strong>
          {t("chat.usageContextTokens", {
            used: contextKnown ? formatCompactTokenCount(context.usedTokens) : unavailable,
            window: formatCompactTokenCount(contextWindow),
          })}
        </strong>
      </div>
      <div className="context-inspector-kpis">
        <div>
          <span>{t("chat.usageTurnTotal")}</span>
          <strong>{turnTotal === undefined ? unavailable : formatCompactTokenCount(turnTotal)}</strong>
        </div>
        <div>
          <span>{t("chat.usageThroughputLabel")}</span>
          <strong>
            {throughput === undefined
              ? t("chat.usageThroughputUnavailable")
              : t(
                  responseOutputEstimated
                    ? "chat.usageThroughputEstimated"
                    : "chat.usageThroughput",
                  {
                    count: formatCompactTokenCount(throughput),
                  },
                )}
          </strong>
        </div>
      </div>
      <div className="context-inspector-summary">
        <div className="context-inspector-summary-row">
          <strong>{t("chat.usageProviderUsage")}</strong>
          <span className="context-inspector-summary-values">
            <span>
              {t("chat.usageInput")} {usage ? formatCompactTokenCount(usage.inputTokens) : unavailable}
            </span>
            <span>
              {t("chat.usageOutput")} {usage ? formatCompactTokenCount(usage.outputTokens) : unavailable}
            </span>
            {usage?.cacheReadTokens !== undefined ? (
              <span>
                {t("chat.usageCacheRead")} {formatCompactTokenCount(usage.cacheReadTokens)}
              </span>
            ) : null}
            {usage?.cacheWriteTokens !== undefined ? (
              <span>
                {t("chat.usageCacheWrite")} {formatCompactTokenCount(usage.cacheWriteTokens)}
              </span>
            ) : null}
            {usage?.reasoningTokens !== undefined ? (
              <span>
                {t("chat.usageReasoning")} {formatCompactTokenCount(usage.reasoningTokens)}
              </span>
            ) : null}
          </span>
        </div>
        <div className="context-inspector-summary-row context-inspector-cache">
          <strong>{t("chat.usageCacheRate")}</strong>
          <span className="context-inspector-summary-values">
            <span>
              {t("chat.usageCacheCurrentRequest")} {cacheRate === undefined ? unavailable : `${cacheRate}%`}
            </span>
            <span title={t("chat.usageCacheTurnScope")}>
              {t("chat.usageCacheTurn")} {turnCacheRate === undefined ? unavailable : `${turnCacheRate}%`}
            </span>
          </span>
        </div>
        <div className="context-inspector-summary-row">
          <strong>{t("chat.usageTools")}</strong>
          <span className="context-inspector-summary-values">
            {toolRows.length > 0
              ? t("chat.usageToolsSummary", {
                  count: toolRows.length,
                  calls: tools.length,
                  tokens: formatCompactTokenCount(toolTotal),
                })
              : t("chat.usageNoTools")}
          </span>
        </div>
        <div className="context-inspector-summary-row">
          <strong>{t("chat.usageImageContext")}</strong>
          <span className="context-inspector-summary-values">
            {imagesKnown ? t("chat.usageImageCount", { count: contextImageCount }) : unavailable}
          </span>
        </div>
        {contextDiagnostics ? (
          <div className="context-inspector-summary-row">
            <strong>{t("chat.usageContextDiagnostics")}</strong>
            <span className="context-inspector-summary-values">
              <span>
                {t("chat.usageContextDiagnosticsSummary", {
                  durable: formatCompactTokenCount(contextDiagnostics.durableTokens),
                  request: formatCompactTokenCount(contextDiagnostics.requestTokens),
                })}
              </span>
              {contextDiagnostics.toolResultsShortened > 0 ||
              contextDiagnostics.thinkingBlocksRemoved > 0 ? (
                <span>
                  {t("chat.usageContextReductions", {
                    tools: contextDiagnostics.toolResultsShortened,
                    thinking: contextDiagnostics.thinkingBlocksRemoved,
                  })}
                </span>
              ) : null}
            </span>
          </div>
        ) : null}
      </div>
      {compaction ? (
        <div className="context-inspector-compaction">
          <span>
            {t("chat.usageCompaction", { times: compaction.generation })}
          </span>
          <strong>~{formatCompactTokenCount(compaction.summaryTokens)}</strong>
        </div>
      ) : null}
    </div>
  ) : null;

  // No percentage, no entry: a new conversation and a compaction that is still
  // waiting for a fresh estimate have no number to report, and an empty ring
  // read as a broken gauge. The trigger appears with its first real estimate.
  if (!contextKnown) return null;

  return (
    <div
      className="context-inspector"
      data-level={level}
      data-open={open ? "true" : "false"}
    >
      <TooltipButton
        ref={triggerRef}
        type="button"
        className="context-inspector-trigger"
        tooltip={accessibleLabel}
        ariaLabel={accessibleLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggleInspector}
      >
        <svg
          className="context-inspector-ring"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <circle
            className="context-inspector-ring-track"
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
          />
          <circle
            className="context-inspector-ring-progress"
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
            strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
            strokeDashoffset={
              CONTEXT_RING_CIRCUMFERENCE * (1 - (contextKnown ? display.ratio : 0))
            }
          />
        </svg>
        {contextKnown ? (
          <span className="context-inspector-ring-value">{`${display.percent}%`}</span>
        ) : null}
      </TooltipButton>
      {popover && typeof document !== "undefined"
        ? createPortal(popover, document.body)
        : null}
    </div>
  );
}
