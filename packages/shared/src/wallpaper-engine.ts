export type WallpaperKind = "image" | "video" | "web" | "scene";
export type WallpaperFit = "cover" | "contain" | "center" | "stretch";

/** A safe, host-owned reference to one local Wallpaper Engine Workshop item. */
export type WallpaperItem = {
  id: string;
  title: string;
  kind: WallpaperKind;
  fit: WallpaperFit;
  previewUrl: string | null;
  mediaUrl: string | null;
  runtimeUrl: string | null;
  entry: string | null;
  selected?: boolean;
  diagnostics: string[];
};

export type WallpaperScanResult = {
  items: WallpaperItem[];
  diagnostics: string[];
};
