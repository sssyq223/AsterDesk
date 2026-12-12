/** Display-only application metadata. Executable paths never cross IPC. */
export interface LauncherAppEntry {
  id: string;
  name: string;
  executableName?: string;
  source: "start-menu" | "app-bundle" | "desktop-entry";
  iconDataUrl?: string;
}
