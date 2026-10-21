import { useEffect, useState } from "react";
import { useAppStore } from "../stores/app-store";
import { cachedReferencedImage, loadReferencedImage, referencedImageKey } from "./referenced-image-cache";

/** Composer and transcript share both resource bytes and content-addressed aliases. */
export function useReferencedImageDataUrl(ref: string | null | undefined, mimeType?: string): string | null {
  const root = useAppStore((state) => state.workspace?.path ?? null);
  const input = ref?.trim() ?? "";
  const reference = /^(https?:|data:|blob:)/i.test(input) ? "" : input;
  const key = referencedImageKey(root, reference);
  const [loaded, setLoaded] = useState<{ key: string; src: string } | null>(null);
  const cached = cachedReferencedImage(root, reference);
  useEffect(() => {
    if (!reference || cachedReferencedImage(root, reference)) return;
    let current = true;
    void loadReferencedImage(root, reference, mimeType).then((resource) => {
      if (current && resource) setLoaded({ key, src: resource.dataUrl });
    });
    return () => { current = false; };
  }, [root, reference, mimeType, key]);
  return cached?.dataUrl ?? (loaded?.key === key ? loaded.src : null);
}
