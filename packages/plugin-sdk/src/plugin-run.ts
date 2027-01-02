/** Independent explicit-context runs. No active chat or desktop tools are inherited. */
export type PluginRunInput = {
  action?: "start";
  agentId?: string;
  mode?: "agent";
  permissionMode?: "readOnly" | "acceptEdits";
  modelKey: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  system?: string;
  /** Explicit native file tools only; defaults to none. */
  tools?: Array<"Read" | "Glob" | "Grep" | "Write" | "Edit">;
  maxTurns?: number;
  maxTokens?: number;
  timeoutMs?: number;
  background?: boolean;
  /** Stage one accepts at most one existing project directory as a narrower root. */
  scope?: { readOnly?: boolean; paths?: string[] };
  onEvent?: (event: PluginRunEvent) => void;
};

export type PluginRunEvent = {
  runId: string;
  type: "text" | "turn" | "tool" | "state";
  text?: string;
  name?: string;
  turn?: number;
  state?: string;
};

export type PluginRunResult = {
  runId: string;
  text: string;
  stopReason: "completed" | "max_turns" | "max_tokens" | "timeout" | "denied" | "failed" | "cancelled";
  turns: number;
  toolCalls: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    incomplete: boolean;
  };
  error?: {
    code: string;
    stage: "setup" | "context" | "model" | "validation" | "tool" | "finalize";
    retryable: boolean;
    toolName?: string;
    turn?: number;
  };
  pendingMessageCount?: number;
  undeliveredMessageIds?: string[];
};

export type PluginRunControl =
  | { action: "stop" | "pause" | "resume" | "status"; runId: string }
  | { action: "send"; runId: string; messages: Array<{ role: "user"; content: string }> };

export type PluginRunStatus = {
  runId: string;
  agentId?: string;
  state: "queued" | "running" | "paused" | "stopping" | "finished";
  acceptedMessageIds?: string[];
  result?: PluginRunResult;
};

export type PluginRunApi = {
  (input: PluginRunInput & { background: true }): Promise<PluginRunStatus>;
  (input: PluginRunInput & { background?: false }): Promise<PluginRunResult>;
  (input: PluginRunControl): Promise<PluginRunStatus>;
  (input: PluginRunInput | PluginRunControl): Promise<PluginRunResult | PluginRunStatus>;
};
