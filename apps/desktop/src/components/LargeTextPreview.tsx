import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { renderedTextPage, textPageCount, textPageIndex } from "../lib/render-content-limits";
import { searchMatchRanges } from "../lib/session-search";
import { TranscriptSearchContext } from "../lib/transcript-search-context";
import "./large-text-preview.css";

type Reading = {
  source: string;
  streaming: boolean;
  offset: number | null;
  reveal?: [number, number];
};

/** Display-only paging. The caller still owns the complete copy/save source. */
export function LargeTextPreview({
  source, rangeStart = 0, streaming = false, className,
}: {
  source: string;
  /** A protected streaming tail can expand to the full source without remounting. */
  rangeStart?: number;
  streaming?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const target = useContext(TranscriptSearchContext);
  const handledSearch = useRef<typeof target>(null);
  const root = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState<Reading>({ source, streaming, offset: null });
  const count = textPageCount(source.length - rangeStart);
  // A mounted component can be reused for a different source. Only append-only
  // updates retain explicit navigation. Completion freezes the followed page.
  let current = reading;
  if (reading.source !== source || reading.streaming !== streaming) {
    const append = source.startsWith(reading.source);
    current = {
      source, streaming,
      offset: append ? reading.offset : null,
      reveal: append ? reading.reveal : undefined,
    };
    if (append && reading.streaming && !streaming && current.offset === null) {
      current.offset = renderedTextPage(source, count - 1, rangeStart).start;
    }
    setReading(current);
  }
  const page = renderedTextPage(source, current.offset === null
    ? (streaming ? count - 1 : 0)
    : textPageIndex(Math.max(0, current.offset - rangeStart), source, rangeStart),
  rangeStart, current.reveal, current.reveal ? undefined : current.offset ?? undefined);

  useLayoutEffect(() => {
    const previous = handledSearch.current;
    if (!target || (previous?.requestId === target.requestId &&
      previous.messageId === target.messageId && previous.sessionId === target.sessionId) ||
      root.current?.closest("[data-message-id]")?.getAttribute("data-message-id") !== target.messageId) return;
    const found = searchMatchRanges(source, target.query)[0];
    if (!found || found[0] < rangeStart) return;
    handledSearch.current = target;
    setReading({ source, streaming, offset: found[0], reveal: found });
  }, [target, source, streaming, rangeStart]);

  const navigate = (index: number) => {
    const next = renderedTextPage(source, index, rangeStart);
    setReading({ source, streaming, offset: next.start });
  };
  return (
    <div ref={root} className="large-text-preview">
      <div className="large-text-preview-controls">
        <button type="button" disabled={page.index === 0} onClick={() => navigate(page.index - 1)}>
          {t("largeTextPreview.previous")}
        </button>
        <span aria-live="polite">{t("largeTextPreview.page", { page: page.index + 1, count: page.count })}</span>
        <button type="button" disabled={page.index === page.count - 1} onClick={() => navigate(page.index + 1)}>
          {t("largeTextPreview.next")}
        </button>
        {streaming && current.offset !== null ? (
          <button type="button" onClick={() => setReading({ source, streaming, offset: null })}>
            {t("largeTextPreview.latest")}
          </button>
        ) : null}
      </div>
      <pre className={className} data-source-start={page.start} data-source-end={page.end}>{page.text}</pre>
    </div>
  );
}
