import type { McpControlOperation } from "./mcp-control";

/**
 * No renderer IPC mutation channel exists for these authenticated operations.
 *
 * They are plugin-only: only an authenticated first-party plugin context can
 * supply the session provenance they require, so they stay callable through
 * PluginRuntime while the external MCP surface hides them.
 */
export const SESSION_COLLABORATION_OPERATIONS: McpControlOperation[] = [
  {
    id: "session/collaboration/spawn", channel: "internal:session-collaboration", risk: "write",
    description: "Create a durable Agent session and deliver its first task with authenticated session provenance.",
    argumentShape: ["{task,title?,modelKey?,projectPath?,notifyOnCompletion?,idempotencyKey?}"],
    pluginOnly: true,
  },
  {
    id: "session/collaboration/send", channel: "internal:session-collaboration", risk: "write",
    description: "Send a task or message to an existing Session ID, preserving context and permissions.",
    argumentShape: ["{sessionId,content,kind?,notifyOnCompletion?,idempotencyKey?}"],
    pluginOnly: true,
  },
  {
    id: "session/collaboration/status", channel: "internal:session-collaboration", risk: "read",
    description: "Read session provenance, current task, recent exchanges and execution state.",
    argumentShape: ["{sessionId}"],
    pluginOnly: true,
  },
  {
    id: "session/collaboration/list", channel: "internal:session-collaboration", risk: "read",
    description: "List bounded, communicable Agent sessions without loading their transcripts.",
    argumentShape: ["{}"],
    pluginOnly: true,
  },
  {
    id: "session/collaboration/result", channel: "internal:session-collaboration", risk: "read",
    description: "Read the durable outcome of a specific delivery or the session's latest delivery.",
    argumentShape: ["{sessionId,messageId?,turnId?}"],
    pluginOnly: true,
  },
  {
    id: "session/collaboration/recordPause", channel: "internal:session-collaboration", risk: "write",
    description: "Record a verified safe pause for an owned completed task; does not stop execution.",
    argumentShape: ["{sessionId,messageId,evidenceMessageId,note}"],
    pluginOnly: true,
  },
  {
    id: "session/collaboration/cancel", channel: "internal:session-collaboration", risk: "write",
    description: "Cancel this plugin's received task without deleting the reusable session or transcript.",
    argumentShape: ["{sessionId,messageId?}"],
    pluginOnly: true,
  },
  { id: "team/execution/begin", channel: "internal:session-collaboration", risk: "write",
    description: "Start an owned ready task execution in the active turn.", argumentShape: ["{executionId}"], pluginOnly: true },
  { id: "team/execution/finish", channel: "internal:session-collaboration", risk: "write",
    description: "Finish one owned task execution without accepting its outcome.", argumentShape: ["{executionId,outcome?,artifacts?}"], pluginOnly: true },
  { id: "team/execution/handoff", channel: "internal:session-collaboration", risk: "write",
    description: "Record an exact task-to-task handoff through the team outbox.", argumentShape: ["{sourceExecutionId,targetExecutionId,text?}"], pluginOnly: true },
  {
    id: "team/plan/read", channel: "internal:session-collaboration", risk: "read",
    description: "Read the current team plan for the authenticated member.",
    argumentShape: ["{version?}"], pluginOnly: true,
  },
  {
    id: "team/plan/publish", channel: "internal:session-collaboration", risk: "write",
    description: "Replace a versioned team plan and notify each assigned member once.",
    argumentShape: ["{plan,expectedVersion,idempotencyKey,trackExecution?}"], pluginOnly: true,
  },
  {
    id: "team/summary/publish", channel: "internal:session-collaboration", risk: "write",
    description: "Publish the leader's final analysis summary to the shared team discussion.",
    argumentShape: ["{teamId,text,idempotencyKey?}"],
    pluginOnly: true,
  },
  {
    id: "team/member/create", channel: "internal:session-collaboration", risk: "write",
    description: "Create a team-scoped discussion member with dedicated role instructions.",
    argumentShape: ["{name,role,instructions,modelKey?,idempotencyKey?}"],
    pluginOnly: true,
  },
  {
    id: "team/member/send", channel: "internal:session-collaboration", risk: "write",
    description: "Ask an authorized member of this team to contribute to the shared discussion.",
    argumentShape: ["{targetMemberId,text,idempotencyKey?}"],
    pluginOnly: true,
  },
];
