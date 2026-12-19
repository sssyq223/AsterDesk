import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { fitCamera, restoreCamera, zoomCamera, type CanvasCamera } from "./team-canvas-camera";

function initialCamera(key: string): CanvasCamera {
  try {
    return restoreCamera(JSON.parse(sessionStorage.getItem(key) ?? "null")) ?? { x: 0, y: 0, scale: 1, mode: "fit" };
  } catch {
    return { x: 0, y: 0, scale: 1, mode: "fit" };
  }
}
export function TeamCanvasViewport({
  width,
  height,
  storageKey,
  children,
}: {
  width: number;
  height: number;
  storageKey: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState(() => initialCamera(storageKey));
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointer: number; x: number; y: number; camera: CanvasCamera } | null>(null);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const resize = () => {
      const { width: vw, height: vh } = element.getBoundingClientRect();
      if (vw < 1 || vh < 1) return;
      setSize({ width: vw, height: vh });
      setCamera((current) => (current.mode === "fit" ? fitCamera(width, height, vw, vh) : current));
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => observer.disconnect();
  }, [width, height]);
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(camera));
    } catch {
      /* View preferences are optional when storage is unavailable. */
    }
  }, [storageKey, camera]);
  const zoom = (factor: number) => setCamera((current) => zoomCamera(current, factor, size.width / 2, size.height / 2));
  const stop = () => {
    drag.current = null;
    setDragging(false);
  };
  return (
    <div className="team-canvas-navigation">
      <div className="team-canvas-toolbar" role="group" aria-label={t("teamConversation.canvasNavigation")}>
        <button type="button" onClick={() => zoom(1 / 1.2)} aria-label={t("teamConversation.zoomOut")}>
          −
        </button>
        <output aria-label={t("teamConversation.zoomLevel")}>{Math.round(camera.scale * 100)}%</output>
        <button type="button" onClick={() => zoom(1.2)} aria-label={t("teamConversation.zoomIn")}>
          +
        </button>
        <button type="button" onClick={() => setCamera(fitCamera(width, height, size.width, size.height))}>
          {t("teamConversation.fitCanvas")}
        </button>
      </div>
      <div
        ref={viewport}
        className="team-canvas-viewport"
        data-testid="team-canvas-viewport"
        data-dragging={dragging}
        aria-label={t("teamConversation.panCanvas")}
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.target as HTMLElement).closest("button,a,input,select")) return;
          drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, camera };
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start || start.pointer !== event.pointerId) return;
          setCamera({
            ...start.camera,
            x: start.camera.x + event.clientX - start.x,
            y: start.camera.y + event.clientY - start.y,
            mode: "manual",
          });
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointer === event.pointerId) {
            stop();
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancel={stop}
        onLostPointerCapture={stop}
      >
        <div
          className="team-canvas-transform"
          data-testid="team-canvas-transform"
          style={{ width, height, transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
