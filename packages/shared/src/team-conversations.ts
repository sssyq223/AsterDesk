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
  /** Instructions scoped to this member's work in the current team. */
  instructions: string;
  modelKey?: string;
  parentId?: string | null;
  depth: number;
  createdAt: string;
};

export type TeamConversationEntry = {
  id: string;
  teamId: string;
  kind: TeamConversationMessageKind;
  speakerKind: TeamConversationSpeakerKind;
  /** Membership event already represented in the roster. */
  invitation?: boolean;
  replyToEntryId?: string;
  deliveries?: Array<{ memberId: string; status: import("./session-collaboration").SessionMessageStatus }>;
  speakerMemberId?: string | null;
  text: string;
  createdAt: string;
};

export type TeamConversation = {
  executionRuns?: TeamTaskRun[];
  planHistory?: TeamPlanRevision[];
  activity?: TeamExecutionDelivery[];
  plan?: TeamPlanRevision;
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

/** Create a new Agent session whose role instructions belong only to this team. */
export type TeamConversationMemberCreateInput = {
  name: string;
  role: string;
  instructions: string;
  modelKey?: string;
  idempotencyKey: string;
};

export type TeamConversationMemberCreateResult = {
  member: TeamConversationMember;
  entry: TeamConversationEntry;
  dispatch: import("./session-collaboration").SessionCollaborationMessage;
};

export type TeamConversationMemberSendInput = {
  targetMemberId: string;
  text: string;
  idempotencyKey: string;
};

export type TeamConversationMemberSendResult = {
  entry: TeamConversationEntry;
  dispatch: import("./session-collaboration").SessionCollaborationMessage;
};

export type TeamConversationMemberUpdateInput = {
  teamId: string;
  memberId: string;
  name?: string;
  role?: string;
  instructions?: string;
};

export type TeamConversationMessageAppendInput = {
  teamId: string;
  /** Renderer-authored messages are always attributed to the user. */
  text: string;
  /** Human-addressed contributions. Including the Leader requests a summary. */
  targetMemberIds?: string[];
  /** Reuses the stored entry when a renderer retries delivery. */
  idempotencyKey?: string;
};

export type TeamConversationSummaryPublishInput =
  | {
      teamId: string;
      text: string;
      /** A work request must publish its complete plan with the summary. */
      plan: TeamPlan;
      expectedVersion?: number;
      /** Required so Host retries can replay the plan and summary together. */
      idempotencyKey: string;
    }
  | {
      teamId: string;
      text: string;
      /** Analysis-only summaries keep the existing summary-only contract. */
      plan?: undefined;
      expectedVersion?: never;
      idempotencyKey?: string;
    };

/** Host-owned team plan. State is reported by the Leader, not acceptance proof. */
export type TeamPlanTask = {
  id: string;
  assigneeId: string;
  brief: string;
  dependsOn?: string[];
  state?: "pending" | "running" | "completed" | "blocked";
};
export type TeamPlan = {
  goal: string;
  acceptance: string;
  leaderId: string;
  tasks: TeamPlanTask[];
};
export type TeamPlanRevision = {
  executionRunId?: string;
  version: number;
  expectedVersion: number;
  idempotencyKey: string;
  plan: TeamPlan;
  markdown: string;
  /** Project-relative references. Existing file permissions still apply. */
  artifacts: Record<string, string>;
  dispatchIds: string[];
};

/** Read-only Host dispatch ancestry; reported plan states never override it. */
export type TeamExecutionDelivery = {
  id: string;
  roundId: string;
  sourceMemberId: string;
  targetMemberId: string;
  status: import("./session-collaboration").SessionMessageStatus;
  createdAt: string;
  startedAt?: string | null;
  endedAt?: string | null;
  steps: number;
};


export type TeamTaskExecution = {
  id: string; taskId: string; assigneeId: string; sessionId: string;
  dependsOn: string[];
  status: "pending" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "blocked";
  artifactDirectory?: string | null; artifacts: string[];
  turnId?: string | null; startedAt?: string | null; endedAt?: string | null;
  startSeq?: number | null; endSeq?: number | null; steps: number;
};
export type TeamTaskHandoff = {
  id: string; sourceExecutionId: string; targetExecutionId: string;
  messageId?: string | null; text: string; createdAt: string;
  status: import("./session-collaboration").SessionMessageStatus | "coalesced";
};
export type TeamTaskRun = {
  id: string; teamId: string; pluginId: string; planVersion: number; createdAt: string;
  executions: TeamTaskExecution[]; handoffs: TeamTaskHandoff[];
};
