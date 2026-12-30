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
  selectedTextOccurrence?: number;
  sourceContent?: string;
  title?: string;
};

const MARKER_HEIGHT = 8;
const POPOVER_HEIGHT = 180;

function findTextRange(root: HTMLElement, text: string, occurrence = 0): Range | null {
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
  if (!Number.isSafeInteger(occurrence) || occurrence < 0) return null;
  let startIndex = -1;
  for (let index = 0; index <= occurrence; index += 1) {
    startIndex = fullText.indexOf(needle, startIndex + 1);
    if (startIndex < 0) return null;
  }
  const endIndex = startIndex + needle.length;
  const startNode = nodes.find((entry) => startIndex >= entry.start && startIndex < entry.end);
  const endNode = nodes.find((entry) => endIndex > entry.start && endIndex <= entry.end);
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode.node, startIndex - startNode.start);
  range.setEnd(endNode.node, endIndex - endNode.start);
  return range;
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
  const messages = useAppStore((state) => state.messages);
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
        const parent = session.sideAskParent ?? parentFor(sessionMeta[session.id]);
        if (!parent || parent.sessionId !== sessionId || !(parent.selectedText || parent.displayQuestion || parent.question)) return null;
        return {
          childId: session.id,
          parentMessageId: parent.messageId,
          question: parent.question ?? "",
          displayQuestion: parent.displayQuestion,
          selectedText: parent.selectedText,
          selectedTextOccurrence: parent.selectedTextOccurrence,
          sourceContent: messages.find((message) => message.id === parent.messageId)?.content,
          title: parent.title,
        };
      })
      .filter((marker): marker is SideAskMarker => Boolean(marker))
      .sort((left, right) => left.childId.localeCompare(right.childId));
  }, [messages, sessionId, sessionMeta, sessions]);

  const markerKey = markers.map((marker) => `${marker.childId}:${marker.parentMessageId}`).join("\u0000");

  const measure = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    const next: Record<string, number> = {};
    const railRect = rail.getBoundingClientRect();
    // Several SideAsk questions can be attached to the same source response.
    // Their anchors are therefore identical; spread each group around that
    // anchor so the right rail never collapses multiple records into one line.
    const groupCounts = new Map<string, number>();
    for (const marker of markers) {
      groupCounts.set(
        marker.parentMessageId,
        (groupCounts.get(marker.parentMessageId) ?? 0) + 1,
      );
    }
    const groupIndexes = new Map<string, number>();
    for (const [index, marker] of markers.entries()) {
      const fallbackTop = markers.length > 1
        ? ((rail.clientHeight - MARKER_HEIGHT) * (index + 1)) / (markers.length + 1)
        : 8;
      const source = Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
      ).find((node) => node.dataset.messageId === marker.parentMessageId);
      if (!source) {
        // Transcript virtualization can temporarily remove a source row while
        // its SideAsk record remains valid. Keep that marker visible instead
        // of stacking it on another marker's fallback position.
        next[marker.childId] = Math.max(
          0,
          Math.min(rail.clientHeight - MARKER_HEIGHT, fallbackTop),
        );
        continue;
      }
      const row = source.closest<HTMLElement>(".message-row") ?? source;
      const rowRect = row.getBoundingClientRect();
      const baseTop = rowRect.top - railRect.top + rowRect.height / 2;
      const count = groupCounts.get(marker.parentMessageId) ?? 1;
      const groupIndex = groupIndexes.get(marker.parentMessageId) ?? 0;
      groupIndexes.set(marker.parentMessageId, groupIndex + 1);
      const spread = MARKER_HEIGHT + 2;
      const offset = (groupIndex - (count - 1) / 2) * spread;
      next[marker.childId] = Math.max(
        0,
        Math.min(rail.clientHeight - MARKER_HEIGHT, baseTop + offset),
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

  // Saved source ranges outlive the tab. Never paint an ancestor as a fallback:
  // browsers without Custom Highlights still have the rail and history entries.
  useEffect(() => {
    const scroll = scrollRef.current;
    const cssHighlights = typeof CSS !== "undefined" ? CSS.highlights : undefined;
    const HighlightConstructor = typeof Highlight !== "undefined" ? Highlight : undefined;
    if (!scroll || !cssHighlights || !HighlightConstructor) return;
    const name = "sideask-source-selected";
    let highlight: Highlight | undefined;
    let ranges: { bubble: HTMLElement; range: Range; marker?: SideAskMarker }[] = [];
    let pointerTarget: Element | undefined;
    const setPointer = (next?: Element) => {
      if (next === pointerTarget) return;
      pointerTarget?.classList.remove("sideask-source-pointer");
      pointerTarget = next;
      pointerTarget?.classList.add("sideask-source-pointer");
    };
    const clearPointer = () => setPointer();
    const clear = () => {
      clearPointer();
      for (const { range } of ranges) highlight?.delete(range);
      if (highlight?.size === 0 && cssHighlights.get(name) === highlight) cssHighlights.delete(name);
      ranges = [];
    };
    const refresh = () => {
      clear();
      const rows = Array.from(scroll.querySelectorAll<HTMLElement>("[data-message-id]"));
      const add = (messageId: string, question?: string, selectedText?: string, marker?: SideAskMarker, occurrence = marker?.selectedTextOccurrence) => {
        const node = rows.find((row) => row.dataset.messageId === messageId);
        const bubble = node?.closest<HTMLElement>(".message-bubble") ?? node;
        if (!bubble) return;
        const text = resolveSideAskSelection(bubble.textContent || "", question, selectedText);
        const range = text ? findTextRange(bubble, text, occurrence) : null;
        if (range) ranges.push({ bubble, range, marker });
      };
      for (const marker of markers) {
        add(marker.parentMessageId, marker.displayQuestion || marker.question, marker.selectedText, marker);
      }
      if (target && target.sessionId === sessionId && !markers.some((marker) => marker.childId === target.childId)) {
        add(target.messageId, target.displayQuestion || target.question, target.selectedText, undefined, target.selectedTextOccurrence);
      }
      if (!ranges.length) return;
      // Retained transcript panes share the named Highlight; dispose only this
      // pane's ranges so hiding/unmounting another pane cannot erase them.
      highlight = cssHighlights.get(name) ?? new HighlightConstructor();
      for (const { range } of ranges) highlight.add(range);
      cssHighlights.set(name, highlight);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(scroll, { childList: true, characterData: true, subtree: true });

    const interactive = (event: MouseEvent) => event.target instanceof Element &&
      Boolean(event.target.closest("a, button, input, textarea, select, [contenteditable], [role='button']"));
    const hit = (event: MouseEvent) => {
      const { target, clientX: x, clientY: y } = event;
      if (!(target instanceof Element) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || interactive(event)) return;
      return ranges.find(({ bubble, range, marker }) => marker && bubble.contains(target) &&
        Array.from(range.getClientRects()).some((rect) =>
          x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom,
        ))?.marker;
    };
    let press: { x: number; y: number; childId: string; dragged: boolean } | undefined;
    const onDown = (event: PointerEvent) => {
      press = undefined;
      clearPointer();
      if (event.button !== 0) return;
      const marker = hit(event);
      if (marker) press = { x: event.clientX, y: event.clientY, childId: marker.childId, dragged: false };
    };
    const onMove = (event: PointerEvent) => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) press.dragged = true;
      const overSource = !event.buttons && event.pointerType !== "touch" && hit(event);
      setPointer(overSource && event.target instanceof Element ? event.target : undefined);
    };
    const onCancel = () => {
      press = undefined;
      clearPointer();
    };
    const onClick = (event: MouseEvent) => {
      const start = press;
      press = undefined;
      if (!start || start.dragged || event.defaultPrevented || event.button !== 0 ||
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4 ||
          !window.getSelection()?.isCollapsed) return;
      const marker = hit(event);
      if (!marker || marker.childId !== start.childId) return;
      setSelectedId(marker.childId);
      setHovered(null);
      openSideAskPanel(marker.parentMessageId, {
        childId: marker.childId,
        question: marker.question,
        displayQuestion: marker.displayQuestion,
        selectedText: marker.selectedText,
        selectedTextOccurrence: marker.selectedTextOccurrence,
        anchorLeft: event.clientX,
        anchorTop: event.clientY,
      });
    };
    scroll.addEventListener("pointerdown", onDown);
    scroll.addEventListener("pointermove", onMove);
    scroll.addEventListener("pointercancel", onCancel);
    scroll.addEventListener("pointerleave", clearPointer);
    scroll.addEventListener("scroll", clearPointer, true);
    scroll.addEventListener("click", onClick);
    return () => {
      observer.disconnect();
      scroll.removeEventListener("pointerdown", onDown);
      scroll.removeEventListener("pointermove", onMove);
      scroll.removeEventListener("pointercancel", onCancel);
      scroll.removeEventListener("pointerleave", clearPointer);
      scroll.removeEventListener("scroll", clearPointer, true);
      scroll.removeEventListener("click", onClick);
      clear();
    };
  }, [markers, openSideAskPanel, scrollRef, sessionId, target]);

  if (!markers.length) return null;
  return (
    <nav className="sideask-rail" ref={railRef} aria-label={t("chat.sideAsk")}>
      {markers.map((marker, index) => (
        <button
          key={marker.childId}
          type="button"
          className={`sideask-marker ${selectedId === marker.childId ? "active" : ""}`}
          style={
            {
              top: `${positions[marker.childId] ?? 8}px`,
              "--dash-w": `${index % 2 === 0 ? 13 : 8}px`,
            } as CSSProperties
          }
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
              selectedTextOccurrence: marker.selectedTextOccurrence,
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
            <div className="minimap-popover-role">
              {t("chat.sideAskReply", { defaultValue: "Source content" })}
            </div>
          </div>
          <div className="minimap-popover-text">
            {(hovered.marker.selectedText || hovered.marker.sourceContent || "").trim()}
          </div>
          <div className="minimap-popover-role-row sideask-popover-question-label">
            <div className="minimap-popover-role">
              {t("chat.sideAskQuestion", { defaultValue: "User question" })}
            </div>
          </div>
          <div className="minimap-popover-text">
            {hovered.marker.displayQuestion || hovered.marker.question}
          </div>
        </div>
      ) : null}
    </nav>
  );
});
