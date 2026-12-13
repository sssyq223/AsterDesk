/** Durable Host-owned team discussion projections. */
export type TeamConversationStatus = "discussion" | "summary_complete";

export type TeamConversationSpeakerKind = "user" | "leader" | "member";
export type TeamConversationMessageKind = "message" | "summary";

export type TeamConversationMember = {
  id: string;
  teamId: string;
  /** Null when the linked Agent session was removed. */
  sessionId?: string | null;
  name: string;
  role?: string;
  parentId?: string | null;
  createdAt: string;
};

export type TeamConversationEntry = {
  id: string;
  teamId: string;
  kind: TeamConversationMessageKind;
  speakerKind: TeamConversationSpeakerKind;
  speakerMemberId?: string | null;
  text: string;
  createdAt: string;
};

export type TeamConversation = {
  id: string;
  title: string;
  status: TeamConversationStatus;
  createdAt: string;
  updatedAt: string;
  members: TeamConversationMember[];
  entries: TeamConversationEntry[];
};

export type TeamConversationCreateInput = {
  title?: string;
  projectPath?: string | null;
};

export type TeamConversationMemberAddInput = {
  teamId: string;
  sessionId: string;
  name: string;
  role?: string;
  parentId?: string | null;
};

export type TeamConversationMessageAppendInput = {
  teamId: string;
  /** Renderer-authored messages are always attributed to the user. */
  text: string;
  /** Reuses the stored entry when a renderer retries delivery. */
  idempotencyKey?: string;
};
