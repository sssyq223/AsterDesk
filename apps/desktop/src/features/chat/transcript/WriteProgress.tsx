import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Trans } from "react-i18next";
import { useAppStore } from "../../../stores/app-store";

/** Rows in each digit strip, so a wrap-around can roll forward and snap back. */
const STRIP_ROWS = 20;
/** Height of one strip row in `em`, kept in sync with `.odo-strip > span`. */
const ROW_EM = 1.3;
/** Brightening pulse duration after a roll, in milliseconds. */
const BRIGHT_MS = 520;

type Slot = { position: number };

/**
 * The running tool whose live write progress belongs in a summary row.
 * Returns the first preview the session reports for a pending call.
 */
export function useLiveWriteProgress(
  sessionId: string | null | undefined,
): { toolCallId: string; path?: string } | undefined {
  const progress = useAppStore((state) => state.getWriteProgress());
  const read = useCallback(() => {
    if (!sessionId) return undefined;
    const pending = progress.getPending(sessionId);
    const toolCallId = pending?.[0]?.toolCallId;
    if (!toolCallId) return undefined;
    const preview = progress.getSnapshot(sessionId, toolCallId);
    if (!preview?.path) return undefined;
    return { toolCallId, path: preview.path };
  }, [progress, sessionId]);
  const subscribe = useCallback(
    (notify: () => void) => (sessionId ? progress.subscribe(sessionId, notify) : () => {}),
    [progress, sessionId],
  );
  return useSyncExternalStore(subscribe, read, () => undefined);
}

/** Digits that roll vertically in place: one strip per decimal place. */
function RollingCount({ lines }: { lines: number }) {
  const text = String(lines);
  const slotsRef = useRef<Slot[]>([]);
  const stripsRef = useRef<(HTMLSpanElement | null)[]>([]);
  const shownRef = useRef<number | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [bright, setBright] = useState(false);

  useEffect(() => {
    const changed = shownRef.current !== undefined && shownRef.current !== lines;
    const first = shownRef.current === undefined;
    shownRef.current = lines;

    for (let place = 0; place < text.length; place++) {
      const strip = stripsRef.current[place];
      if (!strip) continue;
      const slot = (slotsRef.current[place] ??= { position: -1 });
      const digit = Number(text[text.length - 1 - place]);
      if (slot.position >= 10) {
        // Row n and row n + 10 show the same digit, so snapping back is invisible.
        slot.position -= 10;
        strip.classList.add("no-anim");
        strip.style.transform = `translateY(${-slot.position * ROW_EM}em)`;
        void strip.offsetWidth;
      }
      const current = Math.max(slot.position, 0);
      if (first || !changed || current === digit) {
        slot.position = digit;
        strip.classList.add("no-anim");
        strip.style.transform = `translateY(${-digit * ROW_EM}em)`;
        continue;
      }
      const next = current + ((digit - current + 10) % 10);
      strip.classList.remove("no-anim");
      strip.style.transform = `translateY(${-next * ROW_EM}em)`;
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
  const progress = useAppStore((state) => state.getWriteProgress());
  const subscribe = useCallback(
    (notify: () => void) => progress.subscribe(sessionId, notify, toolCallId),
    [progress, sessionId, toolCallId],
  );
  const preview = useSyncExternalStore(
    subscribe,
    () => progress.getSnapshot(sessionId, toolCallId),
    () => undefined,
  );
  if (!preview) return null;
  return (
    <span className="write-progress-total" aria-live="off">
      <Trans
        i18nKey="chat.generatedLines"
        components={{ counter: <RollingCount lines={preview.lines} /> }}
      />
    </span>
  );
}
