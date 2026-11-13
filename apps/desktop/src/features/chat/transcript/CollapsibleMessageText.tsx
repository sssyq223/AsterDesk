import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown } from "../../../components/icons";
import { useDisclosureAnchorNotifier } from "../../../lib/disclosure-anchor-context";

/** Only presentation is clipped; copying and editing keep the canonical text. */
export function CollapsibleMessageText({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const id = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const notifyAnchor = useDisclosureAnchorNotifier();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const body = bodyRef.current;
    if (!viewport || !body) return;
    const measure = () => {
      // Retained hidden panes have no usable geometry. Re-measure on reveal.
      if (viewport.getBoundingClientRect().width <= 0) return;
      const lineHeight = Number.parseFloat(getComputedStyle(viewport).lineHeight);
      if (Number.isFinite(lineHeight)) {
        setOverflows(body.getBoundingClientRect().height > lineHeight * 8 + 1);
      }
    };
    measure();
    // Observe the full body as well as its clipped viewport: font loading or
    // wrapping can change hidden lines without changing the viewport height.
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(body);
    return () => observer.disconnect();
  }, [children]);

  return <div className="message-text-disclosure">
    <div id={id} ref={viewportRef}
      className={`message-user-text selectable message-text-preview${expanded ? " is-expanded" : ""}`}>
      <div ref={bodyRef}>{children}</div>
    </div>
    {overflows ? <button type="button" className="message-text-toggle"
      aria-expanded={expanded} aria-controls={id}
      onClick={(event) => {
        // Expand from the visible beginning; collapse keeps the clicked control
        // in view through the transcript's existing disclosure scroll owner.
        notifyAnchor?.(expanded ? event.currentTarget : viewportRef.current);
        setExpanded(value => !value);
      }}>
      {t(expanded ? "chat.collapseMessage" : "chat.expandMessage")}
      <IconChevronDown size={12} style={expanded ? { transform: "rotate(180deg)" } : undefined} aria-hidden />
    </button> : null}
  </div>;
}
