/** Main-owned identities only. Renderer cannot choose a URL, preload or policy. */
export type WorkPanelGuestDescriptor = {
  id: string;
  src: string;
  partition: string;
  bounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
  layer: "plugin" | "page";
};
export type WorkPanelGuestSnapshot = { revision: number; guests: WorkPanelGuestDescriptor[] };
