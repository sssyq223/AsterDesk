import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import type { SessionMeta } from "../lib/sidebar-preferences";
import { resolveSideAskSelection } from "../lib/sideask";

type SideAskMarker = {
  childId: string;
  parentMessageId: string;
  question: string;
  displayQuestion?: string;
  selectedText?: string;
  title?: string;
};

const MARKER_HEIGHT = 8;
const POPOVER_HEIGHT = 132;

function findTextRange(root: HTMLElement, text: string): Range | null {
  const needle = text.trim();
  if (!needle || typeof document === "undefined") return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number; end: number }[] = [];
  let fullText = "";
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const node = current as Text;
    const start = fullText.length;
    fullText += node.data;
    nodes.push({ node, start, end: fullText.length });
  }
  const startIndex = fullText.indexOf(needle);
  if (startIndex < 0) return null;
  const endIndex = startIndex + needle.length;
  const startNode = nodes.find((entry) => startIndex >= entry.start && startIndex < entry.end);
  const endNode = nodes.find((entry) => endIndex > entry.start && endIndex <= entry.end);
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode.node, startIndex - startNode.start);
  range.setEnd(endNode.node, endIndex - endNode.start);
  return range;
}

function findSelectionHost(root: HTMLElement, text: string): HTMLElement | null {
  const needle = text.trim();
  if (!needle) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const node = current as Text;
    if (!node.data.includes(needle)) continue;
    // Markdown puts product names such as PocketShop in a <code> node. Use
    // that smallest inline host for the fallback paint so the whole answer is
    // never tinted when the Custom Highlight API is unavailable.
    return node.parentElement?.closest("code, a, strong, em, span, p, li") ?? node.parentElement;
  }
  return null;
}

function parentFor(meta: SessionMeta | undefined) {
  return meta?.sideAskParent;
}

export const SideAskMinimap = memo(function SideAskMinimap({
  sessionId,
  scrollRef,
}: {
  sessionId?: string;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const sessions = useAppStore((state) => state.sessions);
  const sessionMeta = useAppStore((state) => state.sessionMeta);
  const openSideAskPanel = useAppStore((state) => state.openSideAskPanel);
  const target = useAppStore((state) => state.sideAskPanelTarget);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hovered, setHovered] = useState<{
    marker: SideAskMarker;
    top: number;
  } | null>(null);
  const [positions, setPositions] = useState<Record<string, number>>({});
  const railRef = useRef<HTMLElement>(null);

  const markers = useMemo<SideAskMarker[]>(() => {
    if (!sessionId) return [];
    return sessions
      .map((session): SideAskMarker | null => {
        const parent = parentFor(sessionMeta[session.id]);
        if (!parent || parent.sessionId !== sessionId || !parent.question) return null;
        return {
          childId: session.id,
          parentMessageId: parent.messageId,
          question: parent.question,
          displayQuestion: parent.displayQuestion,
          selectedText: parent.selectedText,
          title: parent.title,
        };
      })
      .filter((marker): marker is SideAskMarker => Boolean(marker))
      .sort((left, right) => left.childId.localeCompare(right.childId));
  }, [sessionId, sessionMeta, sessions]);

  const markerKey = markers.map((marker) => `${marker.childId}:${marker.parentMessageId}`).join("\u0000");

  const measure = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    const next: Record<string, number> = {};
    const railRect = rail.getBoundingClientRect();
    for (const marker of markers) {
      const source = Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
      ).find((node) => node.dataset.messageId === marker.parentMessageId);
      if (!source) continue;
      const row = source.closest<HTMLElement>(".message-row") ?? source;
      const rowRect = row.getBoundingClientRect();
      next[marker.childId] = Math.max(
        0,
        Math.min(rail.clientHeight - MARKER_HEIGHT, rowRect.top - railRect.top + rowRect.height / 2),
      );
    }
    setPositions((previous) => {
      const same = Object.keys(previous).length === Object.keys(next).length &&
        Object.keys(next).every((key) => previous[key] === next[key]);
      return same ? previous : next;
    });
  }, [markers, scrollRef]);

  useEffect(() => {
    if (!markers.length) {
      setSelectedId(null);
      setPositions({});
      return;
    }
    measure();
    const scroll = scrollRef.current;
    const onScroll = () => requestAnimationFrame(measure);
    scroll?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", measure);
    const content = scroll?.firstElementChild;
    const observer = content && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (content && observer) observer.observe(content);
    return () => {
      scroll?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [markerKey, measure, markers.length, scrollRef]);

  // Give the source assistant row a Word-comment-like selected state while
  // its SideAsk card is open. The class is applied to the owning row because
  // message rendering is split across several transcript components.
  useEffect(() => {
    const rows = Array.from(
      scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
    ).map((node) => node.closest<HTMLElement>(".message-row") ?? node);
    const selectedNode = target && target.sessionId === sessionId
      ? Array.from(
          scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
        ).find((node) => node.dataset.messageId === target.messageId)
      : undefined;
    const selectedRow = selectedNode?.closest<HTMLElement>(".message-row") ?? selectedNode;
    const selectedBubble = selectedNode?.closest<HTMLElement>(".message-bubble") ?? selectedNode;
    const selectedText = selectedBubble
      ? resolveSideAskSelection(
          selectedBubble.textContent || "",
          target?.displayQuestion || target?.question,
          target?.selectedText,
        )
      : undefined;
    const cssHighlights = typeof CSS !== "undefined"
      ? (CSS as typeof CSS & {
          highlights?: { set: (name: string, value: unknown) => void; delete: (name: string) => void };
        }).highlights
      : undefined;
    const HighlightConstructor = typeof window !== "undefined"
      ? (window as typeof window & { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
      : undefined;
    const selectedRange = selectedBubble && selectedText
      ? findTextRange(selectedBubble, selectedText)
      : null;
    const selectionHost = selectedBubble && selectedText
      ? findSelectionHost(selectedBubble, selectedText)
      : null;
    if (selectedRange && cssHighlights && HighlightConstructor) {
      const range = selectedRange;
      if (range) {
        cssHighlights.set("sideask-source-selected", new HighlightConstructor(range));
      }
    }
    selectionHost?.classList.add("sideask-text-selected");
    for (const row of rows) {
      // Do not tint the whole assistant answer when the historical record has
      // no precise selection. The exact text highlight is the source state.
      row.classList.toggle(
        "sideask-source-selected",
        row === selectedRow && Boolean(selectedText && (selectedRange || selectionHost)),
      );
    }
    // If an older Chromium build lacks CSS Highlights, the row accent remains
    // as a safe fallback; modern Electron gets an exact text-only highlight.
    return () => {
      for (const row of rows) row.classList.remove("sideask-source-selected");
      selectionHost?.classList.remove("sideask-text-selected");
      cssHighlights?.delete("sideask-source-selected");
    };
  }, [scrollRef, sessionId, target]);

  if (!markers.length) return null;
  return (
    <nav className="sideask-rail" ref={railRef} aria-label={t("chat.sideAsk")}>
      {markers.map((marker) => (
        <button
          key={marker.childId}
          type="button"
          className={`sideask-marker ${selectedId === marker.childId ? "active" : ""}`}
          style={{ top: `${positions[marker.childId] ?? 8}px` } as CSSProperties}
          aria-label={marker.question}
          aria-pressed={selectedId === marker.childId}
          onMouseEnter={(event) => {
            const rail = railRef.current;
            if (!rail) return;
            const markerTop = event.currentTarget.offsetTop + MARKER_HEIGHT / 2;
            setHovered({
              marker,
              top: Math.min(
                Math.max(markerTop - 36, 0),
                Math.max(rail.clientHeight - POPOVER_HEIGHT, 0),
              ),
            });
          }}
          onMouseLeave={() => setHovered(null)}
          onFocus={(event) => {
            const rail = railRef.current;
            if (!rail) return;
            const markerTop = event.currentTarget.offsetTop + MARKER_HEIGHT / 2;
            setHovered({
              marker,
              top: Math.min(
                Math.max(markerTop - 36, 0),
                Math.max(rail.clientHeight - POPOVER_HEIGHT, 0),
              ),
            });
          }}
          onBlur={() => setHovered(null)}
          onPointerDown={(event) => {
            // Keep the marker interaction independent from transcript drag or
            // selection handlers. The marker is the explicit SideAsk target.
            event.stopPropagation();
          }}
          onClick={(event) => {
            setSelectedId(marker.childId);
            const markerButton = event.currentTarget;
            const rect = markerButton.getBoundingClientRect();
            setHovered(null);
            openSideAskPanel(marker.parentMessageId, {
              childId: marker.childId,
              question: marker.question,
              displayQuestion: marker.displayQuestion,
              selectedText: marker.selectedText,
              anchorLeft: rect.left,
              anchorTop: rect.top,
            });
            const source = Array.from(
              scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
            ).find((node) => node.dataset.messageId === marker.parentMessageId);
            source?.scrollIntoView({ behavior: "auto", block: "center" });
          }}
        />
      ))}
      {hovered ? (
        <div
          className="minimap-popover sideask-popover"
          role="tooltip"
          style={{ top: `${hovered.top}px` }}
        >
          <div className="minimap-popover-role-row">
            <div className="minimap-popover-role">{t("chat.userMessage")}</div>
          </div>
          <div className="minimap-popover-text">
            {hovered.marker.displayQuestion || hovered.marker.question}
          </div>
        </div>
      ) : null}
    </nav>
  );
});
