export type PluginSessionListItem = {
  sessionId: string;
  title: string;
  source: string;
  /** Null on desktop sessions. Import inputs still require an external ID. */
  externalId: string | null;
  projectId: number | null;
  messageCount: number;
  originKind: "imported" | "created";
  bound: { workspace: boolean; model: boolean };
  createdAt: string;
  updatedAt: string;
};

export type PluginSessionListResult = {
  items: PluginSessionListItem[];
  nextCursor?: string;
};

export type PluginSessionGetResult = PluginSessionListItem & {
  projectPath: string | null;
  modelId: string | null;
  providerId: string | null;
  history: {
    projectPath: string | null;
    modelId: string | null;
    providerId: string | null;
  };
};

export type PluginSessionMessageResult = {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  contentTruncated?: boolean;
  createdAt: string;
  /** History distinguishes imports and desktop sessions. Visible excerpts retain the legacy native origin. */
  origin: "external" | "desktop" | "native";
  tool?: {
    name: string;
    callId: string;
    status: "success" | "error";
    args?: unknown;
    result?: unknown;
  };
};

export type PluginSessionMessageListResult = {
  items: PluginSessionMessageResult[];
  nextCursor?: string;
};

/** A transcript write, distinct from a message in a session import. */
export type PluginSessionMessageInput = {
  id?: string;
  role: "user" | "assistant";
  content: string;
  /** RFC3339, oldest first within one write. */
  createdAt: string;
  modelId?: string;
  providerId?: string;
};

export type PluginSessionAppendResult = { messageId: string };
export type PluginSessionReplaceResult = { messageCount: number };
export type PluginSessionDeleteMessageResult = { deleted: boolean; deletedCount: number };
export type PluginSessionTruncateResult = { keptCount: number; discardedCount: number };
