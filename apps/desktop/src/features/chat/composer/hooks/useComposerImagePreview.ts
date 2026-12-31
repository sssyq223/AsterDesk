import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { loadReferencedImage } from "../../../../lib/referenced-image-cache";
import { useAppStore } from "../../../../stores/app-store";
import { isImageReference } from "../image-attachments";
import type { ComposerFileReference } from "../model";

import type { ImagePreviewSource } from "../../../../components/ImagePreviewDialog";
export type ComposerImageSource = ImagePreviewSource;

type PreviewRequest = {
  id: string;
  sessionId: string;
  workspaceRoot: string | null;
  restoreFocus: () => void;
};

/** Own transient attachment reads and preview selection, independently of drafts. */
export function useComposerImagePreview({
  references,
  value,
  sessionId,
  editorRef,
}: {
  references: ComposerFileReference[];
  value: string;
  sessionId: string;
  editorRef: RefObject<HTMLDivElement | null>;
}) {
  const currentSessionId = useAppStore((s) => s.activeSessionId ?? "");
  const workspaceRoot = useAppStore((s) => s.workspace?.path ?? null);
  const images = useMemo(() => references.filter((reference) =>
    reference.sessionId === sessionId &&
    isImageReference(reference),
  ), [references, sessionId]);
  const [request, setRequest] = useState<PreviewRequest | null>(null);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState<{
    images: typeof images;
    workspaceRoot: string | null;
    sources: Map<string, ComposerImageSource>;
  } | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const nextUrls = new Set(
      images
        .map((reference) => reference.previewUrl)
        .filter((url): url is string => Boolean(url?.startsWith("blob:"))),
    );
    for (const url of previewUrlsRef.current) {
      if (!nextUrls.has(url)) URL.revokeObjectURL(url);
    }
    previewUrlsRef.current = nextUrls;
  }, [images]);
  useEffect(() => () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
  }, []);

  useEffect(() => {
    let current = true;
    const sources = new Map<string, ComposerImageSource>();
    const publish = () => {
      if (current) setLoaded({ images, workspaceRoot, sources: new Map(sources) });
    };
    publish();
    for (const reference of images) {
      if (reference.previewUrl) {
        sources.set(reference.id, { status: "ready", src: reference.previewUrl });
        // A local clipboard preview needs no second disk read or base64 decode.
        publish();
        continue;
      }
      void loadReferencedImage(workspaceRoot, reference.path, reference.mimeType).then(
        (result) => {
          sources.set(reference.id, result?.dataUrl
            ? { status: "ready", src: result.dataUrl }
            : { status: "error" });
          publish();
        },
        () => {
          sources.set(reference.id, { status: "error" });
          publish();
        },
      );
    }
    return () => { current = false; };
  }, [images, workspaceRoot, generation]);

  const loadedSources = loaded?.images === images && loaded.workspaceRoot === workspaceRoot
    ? loaded.sources : undefined;
  // Keep ready local images mounted during metadata updates, before effects run.
  const sources = useMemo(() => {
    const ready = new Map<string, ComposerImageSource>(loadedSources);
    for (const image of images) {
      if (image.previewUrl) ready.set(image.id, { status: "ready", src: image.previewUrl });
    }
    return ready;
  }, [images, loadedSources]);
  const visibleImages = images.filter((image) => !image.token || value.includes(image.token));
  const valid = request != null && request.sessionId === currentSessionId &&
    request.sessionId === sessionId && request.workspaceRoot === workspaceRoot &&
    visibleImages.some((image) => image.id === request.id);
  useEffect(() => { if (!valid) setRequest(null); }, [valid]);

  const open = useCallback((reference: ComposerFileReference) => {
    const store = useAppStore.getState();
    if (reference.sessionId !== (store.activeSessionId ?? "")) return;
    const editor = editorRef.current;
    if (!editor) return;
    const focused = document.activeElement;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    const openingWorkspace = store.workspace?.path ?? null;
    setRequest({
      id: reference.id,
      sessionId: reference.sessionId,
      workspaceRoot: openingWorkspace,
      restoreFocus: () => {
        const current = useAppStore.getState();
        if (!editor.isConnected || (current.activeSessionId ?? "") !== reference.sessionId ||
          (current.workspace?.path ?? null) !== openingWorkspace) return;
        if (focused instanceof HTMLElement && focused.isConnected && (editor.contains(focused) || focused.closest(".composer-image-attachments"))) focused.focus();
        else editor.focus();
        if (document.activeElement === editor && range && editor.contains(range.commonAncestorContainer)) {
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
      },
    });
  }, [editorRef]);
  const close = useCallback(() => setRequest(null), []);
  const select = useCallback((id: string) => setRequest((current) => current ? { ...current, id } : null), []);
  const retry = useCallback(() => setGeneration((current) => current + 1), []);
  return {
    images: visibleImages,
    sources,
    open,
    close,
    select,
    retry,
    preview: valid && request ? {
      ...request,
      images: visibleImages,
      source: sources?.get(request.id) ?? { status: "loading" } as ComposerImageSource,
    } : null,
  };
}

export type ComposerImagePreviewController = ReturnType<typeof useComposerImagePreview>;
