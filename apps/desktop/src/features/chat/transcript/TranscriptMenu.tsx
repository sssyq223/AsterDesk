/**
 * The transcript's right-click menu: one surface per conversation, fed by
 * whichever row the pointer asked from.
 *
 * The menu lives at the transcript level because a row cannot own a floating
 * layer that has to outlive it — deleting a message removes its row, and the
 * transcript scroller measures every row for the minimap. Rows therefore
 * publish a request through context (the same shape `TranscriptSearchContext`
 * and `DisclosureAnchorContext` use) and the provider renders exactly one
 * `<ContextMenu>`.
 *
 * The item vocabulary is the one the hover action rows already ship — Copy,
 * Edit, Delete, Regenerate, Branch, versions — now also reachable from the
 * keyboard-visible pointer path instead of hover only.
 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ContextMenu,
  useContextMenu,
  type ContextMenuItem,
  type ContextMenuRequest,
} from "../../../components/ContextMenu";
import { useAppStore } from "../../../stores/app-store";
import { copyTextAndImageDataUrlToClipboard, copyTextAndImageToClipboard } from "../../../lib/copy-image-to-clipboard";
import { api } from "../../../lib/api";
import { IconPlug } from "../../../components/icons";
import { pluginViewPageKey } from "../../../lib/plugin-view-context";
import { selectContextCardSession } from "../context/context-card-session";
import { pluginViewIcon } from "../../../lib/plugin-view-icons";
import { pluginWorkPanelTab } from "../../../lib/work-panel-tabs";

export type OpenTranscriptMenu = (
  event: ReactMouseEvent<HTMLElement>,
  request: ContextMenuRequest,
) => void;

/**
 * A row rendered outside the provider (tests, a focused single-row view) keeps
 * a working handler that opens nothing rather than throwing mid-render.
 */
export const TranscriptMenuContext = createContext<OpenTranscriptMenu>(() => {});

export function useTranscriptMenu(): OpenTranscriptMenu {
  return useContext(TranscriptMenuContext);
}

function selectionSessionKey(sessionId: string) {
  const state = useAppStore.getState();
  if (selectContextCardSession(state)?.id !== sessionId) return null;
  // Even a global view needs a local desktop session for this explicit handoff.
  return pluginViewPageKey("session", sessionId, state);
}

function selectionMenuItems(
  sessionId: string,
  selection: string,
  isCurrentPane: () => boolean,
  failureMessage: string,
): ContextMenuItem[] {
  const state = useAppStore.getState();
  if (!state.pluginViews.length || selection.length >= 64 * 1024 || !selection.trim()
    || new TextEncoder().encode(selection).byteLength >= 64 * 1024) return [];
  const sessionKey = selectionSessionKey(sessionId);
  if (!sessionKey) return [];
  const views = state.pluginViews.filter(view => view.placement !== "sidebar" && view.acceptsTranscriptSelection === true
    && pluginViewPageKey(view.scope, sessionId, state) !== null);
  return views.map((view, index) => {
    const { pluginId, viewId } = view;
    const Icon = pluginViewIcon(view.icon) ?? IconPlug;
    const isCurrent = () => isCurrentPane() && selectionSessionKey(sessionId) === sessionKey
      && useAppStore.getState().pluginViews.some(candidate => candidate.pluginId === pluginId
        && candidate.viewId === viewId && candidate.scope === view.scope
        && candidate.placement !== "sidebar" && candidate.acceptsTranscriptSelection === true);
    return {
      id: `plugin-selection:${view.ref}`,
      label: view.title,
      icon: <Icon size={14} />,
      separatorBefore: index === 0,
      onSelect: () => {
        if (!isCurrent()) return;
        void api.pluginViewOpen(pluginId, viewId, { sessionId, selection }).then(
          () => {
            if (!isCurrent()) return;
            useAppStore.getState().openWorkPanelTabForSession(sessionId, pluginWorkPanelTab(pluginId, viewId));
          },
          () => {
            if (isCurrentPane() && selectionSessionKey(sessionId) === sessionKey) {
              useAppStore.getState().showToast(failureMessage, { variant: "error" });
            }
          },
        );
      },
    };
  });
}

export function TranscriptMenuProvider({ children, sessionId }: { children: ReactNode; sessionId?: string }) {
  const { t } = useTranslation();
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
  const { copyText } = useChatTextActions();
  // A retained pane can leave the screen and return while an open is pending.
  const paneGeneration = useRef(0);
  useLayoutEffect(() => {
    closeContextMenu();
    return () => { paneGeneration.current++; };
  }, [sessionId, closeContextMenu]);
  const openSelectionAwareMenu = useCallback<OpenTranscriptMenu>((event, request) => {
    // Snapshot the live selection before opening/focusing the menu. SideAsk's
    // retained excerpt is intentionally not used: Copy must never reuse an old
    // selection, trim a path, or truncate a long selected passage.
    const root = event.currentTarget;
    const selection = root.ownerDocument.getSelection();
    const selected = selection && !selection.isCollapsed && selection.rangeCount > 0
      && root.contains(selection.anchorNode) && root.contains(selection.focusNode)
      ? selection.toString() : "";
    if (!selected || !selection) {
      openContextMenu(event, request);
      return;
    }
    const items = request.items.map(item => item.id === "copy"
      ? { ...item, onSelect: () => { void copyText(selected); } }
      : item);
    // Copy may span a turn. A plugin may receive only one message's body,
    // never an adjacent attachment, edit field, tool output or action label.
    const body = event.target instanceof Element
      ? event.target.closest(".message-bubble > .prose-chat, .message-bubble .message-user-text") : null;
    if (sessionId && body && root.contains(body) && selection.rangeCount === 1
      && body.contains(selection.anchorNode) && body.contains(selection.focusNode)) {
      const generation = paneGeneration.current;
      items.push(...selectionMenuItems(sessionId, selected, () => paneGeneration.current === generation,
        t("panel.pluginView.failed")));
    }
    openContextMenu(event, { ...request, items });
  }, [copyText, openContextMenu, sessionId, t]);
  return (
    <TranscriptMenuContext.Provider value={openSelectionAwareMenu}>
      {children}
      <ContextMenu state={contextMenu} onClose={closeContextMenu} />
    </TranscriptMenuContext.Provider>
  );
}

/**
 * The clipboard and selection half of a menu item.
 *
 * A menu disappears the moment an item runs, so an item cannot report its
 * outcome through its own state the way the hover copy chips do (see `useCopy`);
 * the toast host carries the outcome instead.
 */
export function useChatTextActions() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);

  const copyText = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(".composer-input")?.focus({ preventScroll: true });
        });
        showToast(t("chat.copied"), { variant: "success" });
      } catch {
        showToast(t("chat.copyFailed"), { variant: "error" });
      }
    },
    [showToast, t],
  );

  const copyTextWithImages = useCallback(
    async (text: string, target: HTMLElement | null) => {
      const image = target?.querySelector<HTMLImageElement>(
        ".message-attachment-image img, img",
      );
      const imageNode = target?.matches("[data-image-ref]")
        ? target
        : target?.querySelector<HTMLElement>("[data-image-ref]");
      const dataUrl = target?.querySelector<HTMLElement>("[data-image-preview-src]")
        ?.dataset.imagePreviewSrc;
      const imageRef = imageNode?.dataset.imageRef ?? target?.dataset.messageImageRef;
      const imageMime = imageNode?.dataset.imageMime ?? target?.dataset.messageImageMime;
      if (!image && !dataUrl && !imageRef) {
        await copyText(text);
        return;
      }
      try {
        if (image) await copyTextAndImageToClipboard(text, image);
        else if (dataUrl) await copyTextAndImageDataUrlToClipboard(text, dataUrl);
        else {
          const result = await api.fsReadImageDataUrl(imageRef!, imageMime);
          if (result.kind !== "image" || !result.dataUrl) throw new Error("Image attachment is unavailable");
          await copyTextAndImageDataUrlToClipboard(text, result.dataUrl);
        }
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(".composer-input")?.focus({ preventScroll: true });
        });
        showToast(t("chat.copied"), { variant: "success" });
      } catch {
        showToast(t("chat.copyFailed"), { variant: "error" });
      }
    },
    [copyText, showToast, t],
  );

  const selectText = useCallback((element: HTMLElement | null) => {
    const selection = window.getSelection();
    if (!element || !selection) return;
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  }, []);

  return { copyText, copyTextWithImages, selectText };
}
