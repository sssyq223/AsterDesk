import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { IconChevronLeft, IconChevronRight, IconClose, IconCopy, IconDownload } from "./icons";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useImagePreviewPan } from "../hooks/useImagePreviewPan";
import { useAppStore } from "../stores/app-store";
import {
  copyImageBlobToClipboard,
  copyImageElementToClipboard,
  downloadImageDataUrl,
} from "../lib/copy-image-to-clipboard";
import "../styles/image-preview.css";

export type ImagePreviewSource =
  | { status: "ready"; src: string }
  | { status: "loading" | "error"; src?: never };

export type ImagePreviewSelection = {
  id: string;
  images: readonly { id: string; name: string }[];
  source: ImagePreviewSource;
  restoreFocus: () => void;
};

/** Shared modal for draft attachments and sent/inline images. */
export function ImagePreviewDialog({ preview, onClose, onSelect, onRetry }: {
  preview: ImagePreviewSelection;
  onClose: () => void;
  onSelect: (id: string) => void;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
  const showToast = useAppStore((state) => state.showToast);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [size, setSize] = useState<{ src: string; width: number; height: number } | null>(null);
  const [manualZoom, setManualZoom] = useState<{ src: string; value: number } | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const index = preview.images.findIndex((image) => image.id === preview.id);
  const reference = preview.images[index];
  const src = preview.source.src;
  const natural = size?.src === src ? size : null;
  const fit = natural && viewport.width > 0 && viewport.height > 0
    ? Math.min(1, viewport.width / natural.width, viewport.height / natural.height) : 1;
  const zoom = manualZoom && manualZoom.src === src ? manualZoom.value : fit;
  const failed = preview.source.status === "error" || (src != null && failedSrc === src);
  const pan = useImagePreviewPan(preview.id, src, {
    x: natural ? Math.max(0, (viewport.width + natural.width * zoom) / 2 - Math.min(32, natural.width * zoom / 2)) : 0,
    y: natural ? Math.max(0, (viewport.height + natural.height * zoom) / 2 - Math.min(32, natural.height * zoom / 2)) : 0,
  });
  useBlockingOverlay();

  useEffect(() => {
    const image = imageRef.current;
    if (!src || !image) return;
    let current = true;
    // A thumbnail may already have decoded the same data URL before this
    // element mounts. Decode also covers cached images without a new load event.
    void image.decode().then(() => {
      if (current && image.naturalWidth > 0) setSize({ src, width: image.naturalWidth, height: image.naturalHeight });
    }, () => { if (current) setFailedSrc(src); });
    return () => { current = false; };
  }, [src, retryKey]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => { dialog.close(); preview.restoreFocus(); };
  }, [preview.restoreFocus]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onOutsidePointerDown = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      if (
        event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom
      ) {
        onClose();
      }
    };
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    return () => window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  }, [onClose]);

  useLayoutEffect(() => {
    const element = viewportRef.current!;
    const resize = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport) { viewport.scrollLeft = 0; viewport.scrollTop = 0; }
    setManualZoom(null);
  }, [preview.id, src]);

  const changeZoom = (value: number) => {
    if (src) setManualZoom({ src, value: Math.min(8, Math.max(Math.min(0.1, fit), value)) });
  };
  useEffect(() => {
    const element = viewportRef.current!;
    const wheel = (event: WheelEvent) => {
      if (!src || !natural) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      if (event.ctrlKey) changeZoom(zoom * Math.exp(-delta / 300));
      else pan.moveBy(-event.deltaX * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientWidth : 1), -delta);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [src, natural, zoom, fit, pan.offset.x, pan.offset.y]);

  const move = (direction: number) => {
    const next = preview.images[index + direction];
    if (next) onSelect(next.id);
  };
  const dismissBackground = (event: React.MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (event.target === event.currentTarget) onClose();
  };
  const copyImage = useCallback(async () => {
    if (!src || failed) return;
    try {
      const image = imageRef.current;
      if (image?.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
        try {
          await copyImageElementToClipboard(image);
          showToast(t("chat.copied"), { variant: "success" });
          return;
        } catch {
          // Fall back to the source blob if a remote preview taints the canvas.
        }
      }
      const response = await fetch(src);
      if (!response.ok) throw new Error(`Image preview request failed: ${response.status}`);
      await copyImageBlobToClipboard(await response.blob());
      showToast(t("chat.copied"), { variant: "success" });
    } catch {
      showToast(t("chat.copyFailed"), { variant: "error" });
    }
  }, [failed, showToast, src, t]);
  return createPortal(
    <>
      <dialog
        ref={dialogRef}
        className="image-preview"
        aria-modal="true"
        aria-label={t("chat.imagePreview.title")}
        onCancel={(event) => { event.preventDefault(); onClose(); }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openContextMenu(event, {
            label: t("chat.imagePreview.title"),
            items: [{
              id: "copy-image",
              label: t("chat.copy"),
              icon: <IconCopy size={14} />,
              disabled: !src || failed,
              onSelect: () => { void copyImage(); },
            }, {
              id: "download-image",
              label: t("chat.imagePreview.download"),
              icon: <IconDownload size={14} />,
              disabled: !src || failed,
              onSelect: () => { if (src) downloadImageDataUrl(src, reference.name); },
            }],
          });
        }}
        onClick={dismissBackground}
        onKeyDown={(event) => {
          // Keep dialog navigation local; Escape must not abort an agent run.
          event.stopPropagation();
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
            event.preventDefault();
            void copyImage();
            return;
          }
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            move(event.key === "ArrowLeft" ? -1 : 1);
          }
        }}
      >
      <header className="image-preview-header">
        <span className="image-preview-name">{reference.name}</span>
        {preview.images.length > 1 ? <span className="image-preview-position" role="status">{t("chat.imagePreview.position", { current: index + 1, total: preview.images.length })}</span> : null}
        <button type="button" className="image-preview-button" autoFocus onClick={onClose} aria-label={t("common.close")} title={t("common.close")}><IconClose size={20} /></button>
      </header>
      <div className="image-preview-viewport" ref={viewportRef} aria-busy={!failed && !natural} onClick={dismissBackground} onClickCapture={pan.onClickCapture} onPointerDownCapture={pan.onPointerDownCapture}>
        {failed ? <div className="image-preview-status" role="status">
          <p>{t("chat.imagePreview.error")}</p>
          <button type="button" className="image-preview-button" onClick={() => { setFailedSrc(null); setSize(null); setRetryKey((value) => value + 1); onRetry?.(); }}>{t("chat.imagePreview.retry")}</button>
        </div> : src ? <img
          ref={imageRef}
          key={`${src}:${retryKey}`}
          src={src}
          alt={reference.name}
          draggable={false}
          {...pan.imageHandlers}
          data-dragging={pan.dragging || undefined}
          style={{
            ...(natural ? { width: natural.width * zoom, height: natural.height * zoom } : {}),
            transform: `translate(-50%, -50%) translate(${pan.offset.x}px, ${pan.offset.y}px)`,
          }}
          onLoad={(event) => setSize({ src, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          onError={() => setFailedSrc(src)}
        /> : <div className="image-preview-status" role="status">{t("common.loading")}</div>}
        {preview.images.length > 1 ? <div className="image-preview-navigation" role="group" aria-label={t("chat.imagePreview.title")}>
          <button type="button" className="image-preview-button image-preview-nav image-preview-nav-previous" disabled={index === 0} onClick={() => move(-1)} aria-label={t("chat.imagePreview.previous")} title={t("chat.imagePreview.previous")}><IconChevronLeft size={18} /></button>
          <button type="button" className="image-preview-button image-preview-nav image-preview-nav-next" disabled={index === preview.images.length - 1} onClick={() => move(1)} aria-label={t("chat.imagePreview.next")} title={t("chat.imagePreview.next")}><IconChevronRight size={18} /></button>
        </div> : null}
      </div>
      </dialog>
      <ContextMenu state={contextMenu} onClose={closeContextMenu} portalTarget={dialogRef.current} />
    </>, document.body,
  );
}
