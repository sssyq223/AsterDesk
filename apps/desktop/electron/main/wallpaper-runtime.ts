import type { WallpaperFit } from "@asterdesk/shared";

export const WALLPAPER_RUNTIME_HOST = "runtime";
export const WALLPAPER_SCHEME = "asterdesk-wallpaper";
const SCENE_RUNTIME_PREFIX = "/wallpaper-engine/scene-live/";

/** Build the isolated WebWallGL page used for a registered scene wallpaper. */
export function sceneWallpaperRuntimeUrl(
  pluginId: string,
  id: string,
  fit: WallpaperFit,
): string {
  const params = new URLSearchParams({
    type: "scene",
    mediaBase: `${WALLPAPER_SCHEME}://${pluginId}`,
    src: id,
    fit,
    resources: "native",
  });
  return `${WALLPAPER_SCHEME}://${WALLPAPER_RUNTIME_HOST}${SCENE_RUNTIME_PREFIX}index.html?${params}`;
}

/**
 * Map only the fixed WebWallGL entry page and its fingerprinted assets. The
 * caller still resolves this relative path inside the bundled runtime root.
 */
export function sceneRuntimeAsset(pathname: string): string | null {
  if (!pathname.startsWith(SCENE_RUNTIME_PREFIX)) return null;
  let relative: string;
  try {
    relative = decodeURIComponent(pathname.slice(SCENE_RUNTIME_PREFIX.length));
  } catch {
    return null;
  }
  if (relative === "index.html") return relative;
  return /^assets\/[a-zA-Z0-9._-]+$/.test(relative) ? relative : null;
}
