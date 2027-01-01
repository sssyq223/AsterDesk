/** Native desktop personal-assistant controls; never a model/plugin/remote command. */
export type AssistantNaturalFollowUpItem = {
  id: string;
  sourceSeq: number;
  quote: string;
  summary: string;
  status: "waiting" | "asked" | "completed" | "cancelled" | "expired" | "answered" | "superseded";
  revision: number;
  createdAt: number;
  dueAt: number;
  askedAt?: number;
};

export type AssistantNaturalFollowUpSnapshot = {
  sessionId: string;
  enabled: boolean;
  revision: number;
  nextCheckAt: number | null;
  items: AssistantNaturalFollowUpItem[];
};

export type AssistantNaturalFollowUpInput =
  | { action: "snapshot" }
  | { action: "setEnabled"; enabled: boolean; expectedRevision: number }
  | { action: "complete" | "cancel"; id: string; expectedRevision: number };
