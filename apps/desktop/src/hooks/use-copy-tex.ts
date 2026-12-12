/** Adapted from PI-Desktop 22c68e487 (LGPL-3.0; repository LICENSE). */
import { useEffect } from "react";
import { texClipboardPayload } from "../lib/selection-tex";

export function useCopyTex(): void {
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => {
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      const text = texClipboardPayload(window.getSelection());
      if (!text) return;

      clipboard.setData("text/plain", text);
      event.preventDefault();
    };
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, []);
}
