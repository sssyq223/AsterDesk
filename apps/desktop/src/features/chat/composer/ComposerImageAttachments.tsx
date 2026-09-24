import { useTranslation } from "react-i18next";
import { ContextMenu, useContextMenu } from "../../../components/ContextMenu";
import { IconClose, IconCopy, IconImage } from "../../../components/icons";
import { useAppStore } from "../../../stores/app-store";
import { copyImageBlobToClipboard } from "../../../lib/copy-image-to-clipboard";
import type { ComposerImagePreviewController } from "./hooks/useComposerImagePreview";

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
                openContextMenu(event, {
                  label: t("chat.imagePreview.title"),
                  items: [{
                    id: "copy-image",
                    label: t("chat.copy"),
                    icon: <IconCopy size={14} />,
                    disabled: source?.status !== "ready",
                    onSelect: () => {
                      if (source?.status !== "ready") return;
                      void fetch(source.src)
                        .then((response) => response.blob())
                        .then(async (blob) => {
                          await copyImageBlobToClipboard(blob);
                          showToast(t("chat.copied"), { variant: "success" });
                        })
                        .catch(() => showToast(t("chat.copyFailed"), { variant: "error" }));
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
