import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { useAppStore } from "../../../stores/app-store";
import { fileNameOf } from "../../../lib/file-kind";
import { ToolActionIcon } from "./shared";

/** Rows in each digit strip, so a wrap-around can roll forward and snap back. */
const STRIP_ROWS = 20;
const ROW_PERCENT = 100 / STRIP_ROWS;
/** Brightening pulse duration after a roll, in milliseconds. */
const BRIGHT_MS = 520;

type Slot = { position: number };

/** Tool names whose streamed arguments produce write progress. */
export function isWriteProgressTool(toolName: string | undefined): boolean {
  return toolName === "Write" || toolName === "Edit" || toolName === "PatchEdit";
}

/** A running write call owns the live progress summary until it finishes. */
export function isRunningWriteMessage(message: UiMessage): boolean {
  return message.toolStatus === "running" && isWriteProgressTool(message.toolName);
}

const WRITE_PATH_KEYS = [
  "path",
  "file_path",
  "filepath",
  "filePath",
  "filename",
  "fileName",
  "file",
] as const;

function writeToolPath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  for (const key of WRITE_PATH_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/** The first pending write row for a session; its object stays stable until the label changes. */
export function usePendingWrite(sessionId: string | null | undefined): UiMessage | undefined {
  const progress = useAppStore((state) => state.getWriteProgress());
  const subscribe = useCallback(
    (notify: () => void) => (sessionId ? progress.subscribe(sessionId, notify) : () => {}),
    [progress, sessionId],
  );
  return useSyncExternalStore(
    subscribe,
    () => (sessionId ? progress.getPending(sessionId)?.[0] : undefined),
    () => undefined,
  );
}

/** One call's frozen/live preview; the store returns the same event object until it changes. */
export function useWritePreview(
  sessionId: string | null | undefined,
  toolCallId: string | undefined,
) {
  const progress = useAppStore((state) => state.getWriteProgress());
  const subscribe = useCallback(
    (notify: () => void) => (
      sessionId && toolCallId ? progress.subscribe(sessionId, notify, toolCallId) : () => {}
    ),
    [progress, sessionId, toolCallId],
  );
  return useSyncExternalStore(
    subscribe,
    () => (sessionId && toolCallId ? progress.getSnapshot(sessionId, toolCallId) : undefined),
    () => undefined,
  );
}

/**
 * The running tool whose live write progress belongs in a summary row.
 * Returns the first preview the session reports for a pending call.
 */
export function useLiveWriteProgress(
  sessionId: string | null | undefined,
): { toolCallId: string; path?: string } | undefined {
  const pending = usePendingWrite(sessionId);
  const preview = useWritePreview(sessionId, pending?.toolCallId);
  const toolCallId = pending?.toolCallId;
  const path = preview?.path;
  return useMemo(
    () => (toolCallId && path ? { toolCallId, path } : undefined),
    [toolCallId, path],
  );
}

export { writeToolPath as writeProgressPath };

/** Digits that roll vertically in place: one strip per decimal place. */
function RollingCount({ lines }: { lines: number }) {
  const text = String(lines);
  const slotsRef = useRef<Slot[]>([]);
  const stripsRef = useRef<(HTMLSpanElement | null)[]>([]);
  const shownRef = useRef<number | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [bright, setBright] = useState(false);

  useLayoutEffect(() => {
    const changed = shownRef.current !== undefined && shownRef.current !== lines;
    const first = shownRef.current === undefined;
    shownRef.current = lines;

    for (let place = 0; place < text.length; place++) {
      const strip = stripsRef.current[place];
      if (!strip) continue;
      const slot = (slotsRef.current[place] ??= { position: -1 });
      const digit = Number(text[text.length - 1 - place]);
      const current = Math.max(slot.position, 0) % 10;
      if (first || !changed || current === digit) {
        slot.position = digit;
        strip.classList.add("no-anim");
        strip.style.transform = `translateY(${-digit * ROW_PERCENT}%)`;
        continue;
      }
      // Finish an interrupted roll before counting steps from its target.
      // The duplicate strip lets a wrapped digit restart on the first copy.
      strip.classList.add("no-anim");
      strip.style.transform = `translateY(${-current * ROW_PERCENT}%)`;
      void strip.offsetWidth;
      const next = current + ((digit - current + 10) % 10);
      strip.style.transitionTimingFunction = `steps(${next - current}, end)`;
      strip.classList.remove("no-anim");
      strip.style.transform = `translateY(${-next * ROW_PERCENT}%)`;
      slot.position = next;
    }

    if (!changed) return;
    setBright(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setBright(false), BRIGHT_MS);
  }, [lines, text]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  return (
    <span
      className={`write-progress-count odo${bright ? " is-bright" : ""}`}
      aria-hidden="true"
    >
      {Array.from({ length: text.length }, (_, index) => {
        const place = text.length - 1 - index;
        return (
          <span
            key={place}
            className="odo-slot"
            ref={(node) => {
              stripsRef.current[place] =
                (node?.firstElementChild as HTMLSpanElement | null) ?? null;
            }}
          >
            <span className="odo-strip no-anim">
              {Array.from({ length: STRIP_ROWS }, (_, row) => (
                <span key={row}>{row % 10}</span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * Live generated-line counter for one tool call. Digits roll position by
 * position; a finished roll only brightens, never recolors.
 */
export function WriteProgress({
  sessionId,
  toolCallId,
}: {
  sessionId: string;
  toolCallId: string;
}) {
  const preview = useWritePreview(sessionId, toolCallId);
  if (!preview) return null;
  return <WriteProgressLines lines={preview.lines} />;
}

export function WriteProgressLines({ lines }: { lines: number }) {
  return (
    <span className="write-progress-total" aria-live="off">
      <Trans
        i18nKey="chat.generatedLines"
        components={{ counter: <RollingCount lines={lines} /> }}
      />
    </span>
  );
}

/**
 * Live write title for an existing summary row. Falls back to the generic
 * writing/editing phrase before the streamed arguments include a path.
 */
export function LiveWriteLabel({
  path,
  toolName,
  className = "tool-activity-label chat-tool-label running",
}: {
  path?: string;
  toolName?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const text = path
    ? t("chat.toolWritingFile", { file: fileNameOf(path) })
    : t(toolName === "Edit" || toolName === "PatchEdit" ? "chat.toolEditing" : "chat.toolWriting");
  return <span className={className}>{text}</span>;
}

/**
 * Live write title and rolling line count for an existing summary row.
 * Callers choose the label class so the row keeps its normal tool ink.
 */
export function LiveWriteStatus({
  lines,
  path,
  toolName,
  labelClassName = "tool-activity-label chat-tool-label running",
}: {
  lines: number;
  path?: string;
  toolName?: string;
  labelClassName?: string;
}) {
  return (
    <>
      <LiveWriteLabel path={path} toolName={toolName} className={labelClassName} />
      <WriteProgressLines lines={lines} />
    </>
  );
}

/**
 * Tail-slot activity row used when a pending write follows assistant prose (or
 * starts before any tail tool group exists), so earlier settled tool groups
 * above the prose are never overwritten.
 */
export const PendingWriteActivityRow = memo(function PendingWriteActivityRow({
  sessionId,
}: {
  sessionId: string | null | undefined;
}) {
  const pendingWrite = usePendingWrite(sessionId);
  const preview = useWritePreview(sessionId, pendingWrite?.toolCallId);
  if (!sessionId || !pendingWrite || !preview) return null;
  const path = preview.path ?? writeToolPath(pendingWrite.toolArgs);
  return (
    <div className="tool-activity-group active is-tool-running pending-write-activity">
      <div className="tool-activity-header" role="status">
        <span className="tool-activity-icon" aria-hidden>
          <ToolActionIcon tool={pendingWrite} />
        </span>
        <LiveWriteLabel path={path} toolName={pendingWrite.toolName} />
        <WriteProgressLines lines={preview.lines} />
      </div>
    </div>
  );
});
