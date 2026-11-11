import { useState } from "react";
import { ImagePreviewDialog } from "./ImagePreviewDialog";

export type ImageLightboxItem = {
  name: string;
  dataUrl: string;
};

export function ImageLightbox({
  name,
  dataUrl,
  images,
  initialIndex = 0,
  onClose,
}: {
  name?: string;
  dataUrl?: string;
  images?: readonly ImageLightboxItem[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const entries = images?.length ? images : [{ name: name || "", dataUrl: dataUrl || "" }];
  const [selectedIndex, setSelectedIndex] = useState(() => Math.max(0, initialIndex));
  const index = Math.min(selectedIndex, entries.length - 1);
  const [restoreFocus] = useState(() => {
    const previous = document.activeElement;
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  });
  return <ImagePreviewDialog
    preview={{
      id: String(index),
      images: entries.map((image, i) => ({ id: String(i), name: image.name })),
      source: { status: "ready", src: entries[index].dataUrl },
      restoreFocus,
    }}
    onClose={onClose}
    onSelect={(id) => setSelectedIndex(Number(id))}
  />;
}
