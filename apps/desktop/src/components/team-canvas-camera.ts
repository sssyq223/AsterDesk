export type CanvasCamera = { x: number; y: number; scale: number; mode: "fit" | "manual" };
export function fitCamera(width: number, height: number, viewportWidth: number, viewportHeight: number): CanvasCamera {
  const scale = Math.min(
    1,
    Math.max(0.05, Math.min((viewportWidth - 24) / Math.max(1, width), (viewportHeight - 24) / Math.max(1, height))),
  );
  return { x: (viewportWidth - width * scale) / 2, y: (viewportHeight - height * scale) / 2, scale, mode: "fit" };
}
export function zoomCamera(camera: CanvasCamera, factor: number, x: number, y: number): CanvasCamera {
  const scale = Math.min(3, Math.max(0.05, camera.scale * factor));
  return {
    x: x - ((x - camera.x) * scale) / camera.scale,
    y: y - ((y - camera.y) * scale) / camera.scale,
    scale,
    mode: "manual",
  };
}
export function restoreCamera(value: unknown): CanvasCamera | undefined {
  if (!value || typeof value !== "object") return;
  const c = value as Record<string, unknown>;
  if (
    [c.x, c.y, c.scale].every((v) => typeof v === "number" && Number.isFinite(v)) &&
    typeof c.scale === "number" &&
    c.scale >= 0.05 &&
    c.scale <= 3 &&
    (c.mode === "fit" || c.mode === "manual")
  ) {
    return { x: Number(c.x), y: Number(c.y), scale: c.scale, mode: c.mode };
  }
}
