import { useTranslation } from "react-i18next";
import { ContextMenu, useContextMenu } from "../../../components/ContextMenu";
import { IconClose, IconCopy, IconImage } from "../../../components/icons";
import { useAppStore } from "../../../stores/app-store";
import { copyImageBlobToClipboard, copyImageElementToClipboard } from "../../../lib/copy-image-to-clipboard";
import type { ComposerImagePreviewController } from "./hooks/useComposerImagePreview";
import type { ComposerAttachmentsController } from "./hooks/useComposerAttachments";

/** Pending paths remain unsendable even when their memory-only retry task is gone. */
export function ComposerAttachmentRecovery({ controller, disabled }: {
  controller: Pick<ComposerAttachmentsController, "recovery" | "retryAttachment" | "removePendingAttachment">;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const recovery = controller.recovery.filter((item) => item.status !== "saving");
  if (recovery.length === 0) return null;
  return <div aria-live="polite">
    {recovery.map((item) => <div key={item.path}>
      <span>{item.name}: {t(`chat.attachmentSave.${item.status}`)}</span>{" "}
      {item.status !== "unavailable" && <button type="button"
        disabled={disabled}
        onClick={() => { void controller.retryAttachment(item.path); }}
      >{t("chat.attachmentSave.retry")}</button>}
      <button type="button" disabled={disabled}
        aria-label={t("chat.removeFileReference", { name: item.name })}
        onClick={() => controller.removePendingAttachment(item.path)}
      >{t("chat.attachmentSave.remove")}</button>
    </div>)}
  </div>;
}

/** Attachment controls sit inside the shell, above and outside the editable draft. */
export function ComposerImageAttachments({ controller, onRemove, disabled }: {
  controller: ComposerImagePreviewController;
  onRemove: (id: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
  const showToast = useAppStore((state) => state.showToast);
  if (!controller.images.length) return null;
  return (
    <>
      <div className="composer-image-attachments">
      {controller.images.map((reference) => {
        const source = controller.sources?.get(reference.id);
        return (
          <div key={reference.id} className="composer-image-attachment">
            <button
              type="button"
              className="composer-image-attachment-open"
              title={reference.path}
              aria-label={`${reference.name} — ${reference.path}`}
              onMouseDown={(event) => { if (event.button === 0) event.preventDefault(); }}
              onClick={() => controller.open(reference)}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                // Keep the already loaded thumbnail around. Fetching the
                // short-lived preview URL again can fail in packaged builds.
                const previewImage = event.currentTarget.querySelector("img");
                openContextMenu(event, {
                  label: t("chat.imagePreview.title"),
                  items: [{
                    id: "copy-image",
                    label: t("chat.copy"),
                    icon: <IconCopy size={14} />,
                    disabled: source?.status !== "ready",
                    onSelect: () => {
                      if (source?.status !== "ready") return;
                      void (async () => {
                        try {
                          if (previewImage instanceof HTMLImageElement) {
                            try {
                              await copyImageElementToClipboard(previewImage);
                            } catch {
                              const response = await fetch(source.src);
                              if (!response.ok) throw new Error(`Image fetch failed: ${response.status}`);
                              await copyImageBlobToClipboard(await response.blob());
                            }
                          } else {
                            const response = await fetch(source.src);
                            if (!response.ok) throw new Error(`Image fetch failed: ${response.status}`);
                            await copyImageBlobToClipboard(await response.blob());
                          }
                          showToast(t("chat.copied"), { variant: "success" });
                        } catch {
                          showToast(t("chat.copyFailed"), { variant: "error" });
                        }
                      })();
                    },
                  }],
                });
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                controller.open(reference);
              }}
            >
              <IconImage size={24} />
              {source?.status === "ready" ? <img src={source.src} alt="" draggable={false} onError={(event) => { event.currentTarget.hidden = true; }} /> : null}
            </button>
            <button
              type="button"
              className="composer-image-attachment-remove"
              disabled={disabled}
              aria-label={t("chat.removeFileReference", { name: reference.name })}
              title={t("chat.removeFileReference", { name: reference.name })}
              onClick={() => onRemove(reference.id)}
            ><IconClose size={12} /></button>
          </div>
        );
      })}
      </div>
      <ContextMenu state={contextMenu} onClose={closeContextMenu} />
    </>
  );
}
