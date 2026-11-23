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
    let width = 0;
    let height = 0;
    // ResizeObserver delivers layout results. Reading rects during each
    // message's mount interleaves React commits with forced transcript layout.
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === viewport) width = entry.contentRect.width;
        if (entry.target === body) height = entry.contentRect.height;
      }
      // A retained hidden pane must keep its disclosure state until revealed.
      if (width <= 0) return;
      const lineHeight = Number.parseFloat(getComputedStyle(viewport).lineHeight);
      if (Number.isFinite(lineHeight)) setOverflows(height > lineHeight * 8 + 1);
    });
    observer.observe(viewport);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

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
