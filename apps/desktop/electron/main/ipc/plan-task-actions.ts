import { ErrorCodes, type PlanTaskActionRequest, type PlanTaskActionResult } from "@asterdesk/shared";

export type PlanTaskActionDependencies = {
  request: (method: string, params: unknown) => Promise<PlanTaskActionResult>;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  isSessionBusy: (sessionId: string) => boolean;
  dispatchExecutionForProposal: (proposalId: string) => Promise<void>;
};

/** Keep task mutations inside the same admission lock as normal user turns. */
export function createPlanTaskActions(deps: PlanTaskActionDependencies) {
  async function mutate(method: "plans.resumeTask" | "plans.cancelTask", input: PlanTaskActionRequest) {
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    const taskId = typeof input?.taskId === "string" ? input.taskId.trim() : "";
    if (!sessionId || !taskId || !Number.isSafeInteger(input?.version) || input.version < 1) {
      throw new Error("invalid task action");
    }
    const release = await deps.acquireSessionOperation(sessionId);
    let result: PlanTaskActionResult;
    try {
      if (deps.isSessionBusy(sessionId)) {
        throw Object.assign(new Error("session busy"), { errorCode: ErrorCodes.AGENT_BUSY });
      }
      result = await deps.request(method, { sessionId, taskId, version: input.version });
    } finally {
      release();
    }
    // Host owns task notifications. Dispatch rechecks the durable claim under
    // its own lock; failed admission leaves the queued task recoverable.
    if (result.execution) await deps.dispatchExecutionForProposal(result.execution.proposalId);
    return result;
  }
  return {
    resume: (input: PlanTaskActionRequest) => mutate("plans.resumeTask", input),
    cancel: (input: PlanTaskActionRequest) => mutate("plans.cancelTask", input),
  };
}
