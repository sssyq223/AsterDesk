import type { IpcMainInvokeEvent, NativeImage, Rectangle, WebContents } from "electron";

const MAX_EDGE = 4096;
const MAX_AREA = 8_388_608;
const MIN_INTERVAL_MS = 250;
const captures = new WeakMap<WebContents, { busy: boolean; started: number }>();
let active = 0;

function parseRegion(input: unknown): Rectangle {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== 4 || Object.keys(input).some(key => !["x", "y", "width", "height"].includes(key))) {
    throw new Error("invalid capture region");
  }
  const { x, y, width, height } = input as Partial<Rectangle>;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number" ||
      ![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
      width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_AREA) {
    throw new Error("invalid capture region");
  }
  return { x, y, width, height };
}

/**
 * Capture only the calling guest. Main owns the surface/authorization callbacks:
 * renderer-reported target IDs or parent-window pixels never enter this API.
 * The surface callback supports both persistent webview and native view backends.
 */
export async function capturePanelRegion(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  input: unknown,
  surface: () => { width: number; height: number } | null,
  authorized: () => boolean,
  now = performance.now(),
): Promise<{ dataUrl: string; width: number; height: number; source: "live" }> {
  const { sender, senderFrame: frame } = event;
  const region = parseRegion(input);
  const prior = captures.get(sender);
  if (active >= 2 || prior?.busy || (prior && now - prior.started < MIN_INTERVAL_MS)) {
    throw new Error("capture rate limited");
  }

  function checkSurface() {
    if (sender.isDestroyed() || !authorized() || !frame || frame.detached || frame !== sender.mainFrame ||
        sender.isLoadingMainFrame() || !frame.url.startsWith("file://") ||
        sender.navigationHistory.getEntryAtIndex(0)?.url.split(/[?#]/)[0] !== frame.url.split(/[?#]/)[0] ||
        frame.framesInSubtree.some(child => child !== frame && child.url !== "about:srcdoc" && child.url !== "about:blank")) {
      throw new Error("invalid capture sender");
    }
    const viewport = surface();
    if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) ||
        viewport.width <= 0 || viewport.height <= 0) throw new Error("capture surface not visible");
    const zoom = sender.getZoomFactor();
    if (!Number.isFinite(zoom) || zoom <= 0 || (region.x + region.width) * zoom > viewport.width ||
        (region.y + region.height) * zoom > viewport.height) throw new Error("capture outside viewport");
    return { zoom, viewport };
  }

  const { zoom, viewport } = checkSurface();
  // Electron expects DIPs. Rounding the two edges together keeps adjacent crops
  // aligned, and rejecting empty DIP rectangles avoids Electron's full-page mode.
  const x = Math.round(region.x * zoom);
  const y = Math.round(region.y * zoom);
  const width = Math.round((region.x + region.width) * zoom) - x;
  const height = Math.round((region.y + region.height) * zoom) - y;
  const rect = parseRegion({ x, y, width, height });
  if (x + width > viewport.width || y + height > viewport.height) throw new Error("capture outside viewport");
  const state = { busy: true, started: now };
  captures.set(sender, state);
  active++;
  // A deadline bounds the reply, not the uncancellable native operation. Keep
  // its permit until native settlement or sender destruction releases resources.
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.busy = false;
    active--;
  };
  let image = await new Promise<NativeImage>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      sender.removeListener("destroyed", onDestroyed);
      release();
    };
    const onDestroyed = () => {
      cleanup();
      reject(new Error("capture sender destroyed"));
    };
    const timer = setTimeout(() => reject(new Error("capture timed out")), 15_000);
    timer.unref();
    sender.once("destroyed", onDestroyed);
    try {
      sender.capturePage(rect, { stayHidden: true }).then(value => {
        cleanup();
        resolve(value);
      }, error => {
        cleanup();
        reject(error);
      });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
  const current = checkSurface();
  if (current.zoom !== zoom || x + width > current.viewport.width || y + height > current.viewport.height || image.isEmpty()) {
    throw new Error("capture unavailable");
  }
  const size = image.getSize();
  if (size.width !== region.width || size.height !== region.height) image = image.resize({ width: region.width, height: region.height });
  const png = image.toPNG({ scaleFactor: 1 });
  if (!png.length) throw new Error("capture unavailable");
  return { dataUrl: `data:image/png;base64,${png.toString("base64")}`, width: region.width, height: region.height, source: "live" };
}
