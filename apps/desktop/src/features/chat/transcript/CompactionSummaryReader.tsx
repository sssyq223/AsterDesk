import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Markdown } from "../../../components/Markdown";

type Heading = { id: string; text: string; level: number; element: HTMLElement };

/** Presentation only: the original summary remains the source of truth. */
export function CompactionSummaryReader({ source }: { source: string }) {
  const { t } = useTranslation();
  const prefix = useId();
  const articleRef = useRef<HTMLDivElement>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [raw, setRaw] = useState(false);

  useEffect(() => {
    if (raw) return;
    const elements = articleRef.current?.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");
    setHeadings(Array.from(elements ?? [], (element, index) => {
      const id = `${prefix}-heading-${index}`;
      element.id = id;
      element.tabIndex = -1;
      return { id, text: element.textContent ?? "", level: Number(element.tagName.slice(1)), element };
    }));
  }, [source, raw, prefix]);

  return (
    <div className="compaction-reader">
      <fieldset className="compaction-reader-toolbar" aria-label={t("chat.compactionView")}>
        <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>{t("chat.compactionRead")}</button>
        <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>{t("chat.compactionSource")}</button>
      </fieldset>
      <div className="compaction-reader-layout" data-source-view={raw || undefined}>
        {!raw && headings.length > 1 ? (
          <nav className="compaction-reader-outline" aria-label={t("chat.compactionContents")}>
            <strong>{t("chat.compactionContents")}</strong>
            {headings.map((heading) => (
              <button key={heading.id} type="button" data-level={heading.level} onClick={() => {
                heading.element.scrollIntoView({ block: "start" });
                heading.element.focus({ preventScroll: true });
              }}>{heading.text}</button>
            ))}
          </nav>
        ) : null}
        <section className="compaction-reader-content" key={raw ? "source" : "reading"}
          aria-label={t(raw ? "chat.compactionSource" : "chat.compactionRead")}>
          {raw ? <pre className="compaction-reader-source">{source}</pre> : (
            <div ref={articleRef} className="prose-chat compaction-reader-article">
              <Markdown source={source} renderDiagrams={false} />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
