import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { WallpaperItem } from "@asterdesk/shared";
import { api } from "../lib/api";
import { dominantWallpaperEdgeColor, wallpaperPolarity, type WallpaperPolarity } from "../lib/wallpaper-color";

export function WallpaperBackground() {
  const [selected, setSelected] = useState<WallpaperItem | null>(null);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [letterboxColor, setLetterboxColor] = useState<string | null>(null);
  const [polarity, setPolarity] = useState<WallpaperPolarity | null>(null);
  const [runtime, setRuntime] = useState<{
    url: string | null;
    status: "idle" | "loading" | "ready" | "failed";
  }>({ url: null, status: "idle" });
  const runtimeRef = useRef<HTMLIFrameElement>(null);
  const pointerRef = useRef<{
    u: number;
    v: number;
    buttons: number;
    mods: number;
  } | null>(null);

  useEffect(() => {
    let frame: number | null = null;
    const sendPointer = () => {
      frame = null;
      const pointer = pointerRef.current;
      if (!pointer) return;
      runtimeRef.current?.contentWindow?.postMessage({
        type: "asterdesk-wallpaper-pointer",
        action: "move",
        ...pointer,
      }, "*");
    };
    const handlePointerMove = (event: PointerEvent) => {
      const width = Math.max(1, window.innerWidth);
      const height = Math.max(1, window.innerHeight);
      pointerRef.current = {
        u: Math.max(0, Math.min(1, event.clientX / width)),
        v: Math.max(0, Math.min(1, event.clientY / height)),
        buttons: event.buttons,
        mods: (event.ctrlKey ? 1 : 0)
          | (event.shiftKey ? 2 : 0)
          | (event.altKey ? 4 : 0)
          | (event.metaKey ? 8 : 0),
      };
      if (frame === null) frame = window.requestAnimationFrame(sendPointer);
    };
    const handlePointerLeave = () => {
      runtimeRef.current?.contentWindow?.postMessage({
        type: "asterdesk-wallpaper-pointer",
        action: "leave",
      }, "*");
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointerdown", handlePointerMove, { passive: true });
    window.addEventListener("pointerup", handlePointerMove, { passive: true });
    window.addEventListener("blur", handlePointerLeave);
    document.addEventListener("mouseleave", handlePointerLeave);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerdown", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerMove);
      window.removeEventListener("blur", handlePointerLeave);
      document.removeEventListener("mouseleave", handlePointerLeave);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let requestId = 0;
    const load = async () => {
      const currentRequestId = ++requestId;
      try {
        const result = await api.listWallpapers();
        if (!alive || currentRequestId !== requestId) return;
        const nextItems = Array.isArray(result?.items) ? result.items : [];
        setSelected(nextItems.find((item) => item.selected) ?? nextItems[0] ?? null);
        setMediaFailed(false);
      } catch (cause) {
        if (!alive || currentRequestId !== requestId) return;
        console.error("Failed to load wallpaper catalog", cause);
        setSelected(null);
      }
    };
    void load();
    const stop = api.onPluginChanged(() => void load());
    return () => {
      alive = false;
      stop();
    };
  }, []);

  const colorSource = selected?.previewUrl ?? selected?.mediaUrl ?? null;
  useEffect(() => {
    let cancelled = false;
    setLetterboxColor(null);
    setPolarity(null);
    if (!colorSource) return () => { cancelled = true; };

    const image = new Image();
    image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.onload = () => {
      if (cancelled) return;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 48;
        canvas.height = 48;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) return;
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const nextColor = dominantWallpaperEdgeColor(pixels, canvas.width, canvas.height);
        if (!cancelled) setLetterboxColor(nextColor);
        // Same decode, same pixels: the ink scale is decided by the artwork, not
        // by whichever day/night theme the user happened to leave selected.
        if (!cancelled) setPolarity(wallpaperPolarity(pixels, canvas.width, canvas.height));
      } catch (cause) {
        console.warn("Failed to derive wallpaper edge color", cause);
      }
    };
    image.onerror = () => {
      if (!cancelled) {
        setLetterboxColor(null);
        setPolarity(null);
      }
    };
    image.src = colorSource;
    return () => {
      cancelled = true;
      image.src = "";
    };
  }, [colorSource]);

  useEffect(() => {
    const root = document.documentElement;
    if (letterboxColor) {
      root.style.setProperty("--wallpaper-dominant-color", letterboxColor);
    } else {
      root.style.removeProperty("--wallpaper-dominant-color");
    }
    return () => {
      root.style.removeProperty("--wallpaper-dominant-color");
    };
  }, [letterboxColor]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.wallpaperPolarity = polarity ?? "";
    return () => {
      delete root.dataset.wallpaperPolarity;
    };
  }, [polarity]);

  const sceneUrl = selected?.kind === "scene" ? selected.runtimeUrl : null;
  useEffect(() => {
    setRuntime({
      url: sceneUrl,
      status: sceneUrl ? "loading" : "idle",
    });
    if (!sceneUrl) return;

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== runtimeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; status?: unknown } | null;
      if (data?.type !== "asterdesk-wallpaper-runtime") return;
      if (data.status === "ready") {
        const pointer = pointerRef.current;
        if (pointer) {
          runtimeRef.current?.contentWindow?.postMessage({
            type: "asterdesk-wallpaper-pointer",
            action: "move",
            ...pointer,
          }, "*");
        }
        setRuntime((current) => current.url === sceneUrl
          ? { url: sceneUrl, status: "ready" }
          : current);
      } else if (data.status === "failed") {
        setRuntime((current) => current.url === sceneUrl
          ? { url: sceneUrl, status: "failed" }
          : current);
      }
    };
    const timeout = window.setTimeout(() => {
      setRuntime((current) => current.url === sceneUrl && current.status === "loading"
        ? { url: sceneUrl, status: "failed" }
        : current);
    }, 30_000);
    window.addEventListener("message", handleMessage);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("message", handleMessage);
    };
  }, [sceneUrl]);

  const videoUrl = selected?.kind === "video" ? selected.mediaUrl : null;
  const imageUrl = selected?.kind === "image"
    ? selected.mediaUrl ?? selected.previewUrl
    : null;
  const scenePreviewUrl = selected?.kind === "scene" ? selected.previewUrl : null;
  const sceneStatus = runtime.url === sceneUrl ? runtime.status : "loading";
  const sceneActive = Boolean(sceneUrl) && sceneStatus !== "failed";
  const active = sceneActive || (!mediaFailed && Boolean(videoUrl || imageUrl));
  const fit = selected?.fit ?? "contain";
  const style = letterboxColor
    ? { "--wallpaper-letterbox-color": letterboxColor } as CSSProperties
    : undefined;

  return (
    <div className="app-scenic-backdrop" data-active={active ? "true" : "false"} data-fit={fit} style={style} aria-hidden>
      {sceneUrl && sceneStatus !== "failed" ? (
        <>
          {scenePreviewUrl && sceneStatus !== "ready"
            ? <img className="app-wallpaper-media" src={scenePreviewUrl} alt="" />
            : null}
          <iframe
            key={sceneUrl}
            ref={runtimeRef}
            className="app-wallpaper-runtime"
            data-ready={sceneStatus === "ready" ? "true" : "false"}
            src={sceneUrl}
            title={selected?.title ?? ""}
            sandbox="allow-scripts allow-same-origin"
            referrerPolicy="no-referrer"
            onError={() => setRuntime({ url: sceneUrl, status: "failed" })}
          />
        </>
      ) : videoUrl && !mediaFailed ? (
        <video className="app-wallpaper-media" src={videoUrl} autoPlay muted loop playsInline onError={() => setMediaFailed(true)} />
      ) : imageUrl && !mediaFailed ? (
        <img className="app-wallpaper-media" src={imageUrl} alt="" onError={() => setMediaFailed(true)} />
      ) : null}
    </div>
  );
}
