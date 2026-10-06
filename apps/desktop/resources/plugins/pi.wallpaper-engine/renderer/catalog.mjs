export const wallpaperKinds = ["scene", "video", "image", "web"];
export const wallpaperFits = ["contain", "cover", "center", "stretch"];

export const wallpaperKindLabels = {
  all: "全部",
  scene: "场景",
  video: "视频",
  image: "图片",
  web: "网页",
};

export const wallpaperFitLabels = {
  contain: "完整",
  cover: "填满",
  center: "居中",
  stretch: "拉伸",
};

export function normalizeWallpaperFit(value) {
  return wallpaperFits.includes(value) ? value : "contain";
}

export function countWallpaperKinds(entries) {
  const counts = Object.fromEntries(wallpaperKinds.map((kind) => [kind, 0]));
  for (const entry of entries) {
    if (wallpaperKinds.includes(entry?.kind)) counts[entry.kind] += 1;
  }
  return counts;
}

export function filterWallpapers(entries, kind) {
  return kind === "all" ? entries : entries.filter((entry) => entry?.kind === kind);
}
