/** Presentation ownership, independent of a retained guest's live document. */
export type WorkPanelGuestOwner = { sessionId: string | null; tabId: string };

export function sameWorkPanelGuestOwner(a?: WorkPanelGuestOwner, b?: WorkPanelGuestOwner): boolean {
  return a?.sessionId === b?.sessionId && a?.tabId === b?.tabId;
}

/** Main-owned identities only. Renderer cannot choose a URL, preload or policy. */
export type WorkPanelGuestDescriptor = {
  id: string;
  src: string;
  partition: string;
  bounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
  layer: "plugin" | "page";
  owner?: WorkPanelGuestOwner;
};
export type WorkPanelGuestSnapshot = { revision: number; guests: WorkPanelGuestDescriptor[] };
