import { ImagePreviewDialog } from "../../../components/ImagePreviewDialog";
import type { ComposerImagePreviewController } from "./hooks/useComposerImagePreview";
import "../../../styles/composer-image-preview.css";

export function ComposerImagePreview({ controller }: { controller: ComposerImagePreviewController }) {
  return controller.preview ? <ImagePreviewDialog
    preview={controller.preview}
    onClose={controller.close}
    onSelect={controller.select}
    onRetry={controller.retry}
  /> : null;
}
