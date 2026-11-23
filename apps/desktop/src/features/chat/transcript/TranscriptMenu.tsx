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
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ContextMenu,
  useContextMenu,
  type ContextMenuRequest,
} from "../../../components/ContextMenu";
import { useAppStore } from "../../../stores/app-store";
import { copyTextAndImageDataUrlToClipboard, copyTextAndImageToClipboard } from "../../../lib/copy-image-to-clipboard";
import { api } from "../../../lib/api";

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

export function TranscriptMenuProvider({ children }: { children: ReactNode }) {
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
  const { copyText } = useChatTextActions();
  const openSelectionAwareMenu = useCallback<OpenTranscriptMenu>((event, request) => {
    // Snapshot the live selection before opening/focusing the menu. SideAsk's
    // retained excerpt is intentionally not used: Copy must never reuse an old
    // selection, trim a path, or truncate a long selected passage.
    const root = event.currentTarget;
    const selection = root.ownerDocument.getSelection();
    const selected = selection && !selection.isCollapsed && selection.rangeCount > 0
      && root.contains(selection.anchorNode) && root.contains(selection.focusNode)
      ? selection.toString() : "";
    openContextMenu(event, selected ? {
      ...request,
      items: request.items.map(item => item.id === "copy"
        ? { ...item, onSelect: () => { void copyText(selected); } }
        : item),
    } : request);
  }, [copyText, openContextMenu]);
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
