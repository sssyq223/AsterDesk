import { IPC, type WallpaperItem, type WallpaperScanResult } from "@asterdesk/shared";
import type { WallpaperEngineService } from "../wallpaper-engine";
import type { IpcRegistrar } from "./types";

export type WallpaperEngineIpcDependencies = {
  registrar: IpcRegistrar;
  service: WallpaperEngineService;
};

/** Renderer-facing, host-owned Wallpaper Engine operations. */
export function registerWallpaperEngineIpc({ registrar, service }: WallpaperEngineIpcDependencies): void {
  registrar.handle(IPC.invoke.wallpaperList, async (): Promise<WallpaperScanResult> => ({
    items: service.list(),
    diagnostics: [],
  }));
  registrar.handle(IPC.invoke.wallpaperSelect, async (id: string | null): Promise<WallpaperItem | null> => service.select(id));
  registrar.handle(IPC.invoke.wallpaperClear, async (): Promise<{ ok: true }> => {
    service.select(null);
    return { ok: true };
  });
}
