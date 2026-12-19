import type { SessionMessageOrigin, TeamMemberRuntimeContext } from "@asterdesk/shared";

/** Validate Host-projected, turn-scoped team metadata at the sidecar boundary. */
export function parseTeamMemberRuntimeContext(value: unknown): TeamMemberRuntimeContext | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("Invalid team member runtime context"), { errorCode: "INVALID_ARGUMENT" });
  }
  const record = value as Record<string, unknown>;
  const allowedKeys = new Set(["teamId", "memberId", "name", "role", "instructions", "depth", "members", "discussion", "addressedSummary", "addressedReview", "responseCharacterLimit", "taskExecution"]);
  const taskExecution = record.taskExecution === undefined ? undefined : parseTaskExecution(record.taskExecution);
  const strings = [record.teamId, record.memberId, record.name, record.role, record.instructions];
  const members = record.members === undefined ? undefined : parseTeamRuntimeMembers(record.members);
  if ((record.taskExecution !== undefined && (!taskExecution || record.addressedReview === true || record.addressedSummary === true)) ||
      Object.keys(record).some((key) => !allowedKeys.has(key)) ||
      strings.some((item) => typeof item !== "string") ||
      (record.teamId as string).length < 1 || (record.teamId as string).length > 128 ||
      (record.memberId as string).length < 1 || (record.memberId as string).length > 128 ||
      (record.name as string).length < 1 || (record.name as string).length > 80 ||
      (record.role as string).length > 120 || (record.instructions as string).length > 12_000 ||
      typeof record.depth !== "number" || !Number.isInteger(record.depth) || record.depth < 0 || record.depth > 4 ||
      (record.discussion !== undefined && (typeof record.discussion !== "string" || record.discussion.length > 12_000)) ||
      (record.responseCharacterLimit !== undefined && (
        (record.addressedReview !== true && record.addressedSummary !== true) ||
        typeof record.responseCharacterLimit !== "number" || !Number.isInteger(record.responseCharacterLimit) ||
        record.responseCharacterLimit < 1 || record.responseCharacterLimit > 9999)) ||
      (record.addressedReview !== undefined && (record.addressedReview !== true || record.depth === 0 ||
        typeof record.discussion !== "string" || !record.discussion.trim())) ||
      (record.addressedSummary !== undefined && (record.addressedSummary !== true || record.depth !== 0 ||
        typeof record.discussion !== "string" || !record.discussion.trim())) ||
      (record.members !== undefined && members === undefined)) {
    throw Object.assign(new Error("Invalid team member runtime context"), { errorCode: "INVALID_ARGUMENT" });
  }
  return {
    ...(taskExecution ? { taskExecution } : {}),
    teamId: record.teamId as string,
    memberId: record.memberId as string,
    name: record.name as string,
    role: record.role as string,
    instructions: record.instructions as string,
    depth: record.depth,
    ...(typeof record.responseCharacterLimit === "number" ? { responseCharacterLimit: record.responseCharacterLimit } : {}),
    ...(record.addressedReview === true ? { addressedReview: true as const } : {}),
    ...(record.addressedSummary === true ? { addressedSummary: true as const } : {}),
    ...(typeof record.discussion === "string" ? { discussion: record.discussion } : {}),
    ...(members !== undefined ? { members } : {}),
  };
}

/** Only initial deliveries from the team Leader may omit private member history. */
export function isAddressedReview(
  context: TeamMemberRuntimeContext, origin: SessionMessageOrigin | undefined, sessionId: string,
): boolean {
  return context.addressedReview === true && context.depth > 0 && Boolean(context.discussion?.trim()) &&
    origin?.kind === "message" && origin.sourceSessionId === context.teamId &&
    origin.targetSessionId === sessionId && sessionId !== context.teamId &&
    Boolean(origin.messageId?.trim()) && !origin.replyToMessageId;
}

function parseTeamRuntimeMembers(value: unknown): TeamMemberRuntimeContext["members"] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const members: NonNullable<TeamMemberRuntimeContext["members"]> = [];
  for (const candidate of value) {
    const member = parseTeamRuntimeMember(candidate);
    if (!member) return undefined;
    members.push(member);
  }
  return members;
}

function parseTeamRuntimeMember(value: unknown): NonNullable<TeamMemberRuntimeContext["members"]>[number] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const member = value as Record<string, unknown>;
  const { id, name, role, depth } = member;
  if (!Object.keys(member).every((key) => ["id", "name", "role", "depth"].includes(key)) ||
      typeof id !== "string" || id.length < 1 || id.length > 128 ||
      typeof name !== "string" || name.length < 1 || name.length > 80 ||
      typeof role !== "string" || role.length > 120 ||
      typeof depth !== "number" || !Number.isInteger(depth) || depth < 0 || depth > 4) {
    return undefined;
  }
  return { id, name, role, depth };
}

function parseTaskExecution(value: unknown): TeamMemberRuntimeContext["taskExecution"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record=value as Record<string,unknown>;
  if (Object.keys(record).length!==4 || Object.keys(record).some(k=>!["runId","executionId","taskId","planVersion"].includes(k)) ||
      [record.runId,record.executionId,record.taskId].some(v=>typeof v!=="string"||v.length<1||v.length>128) ||
      typeof record.planVersion!=="number" || !Number.isSafeInteger(record.planVersion) || record.planVersion<1) return;
  return {runId:record.runId as string,executionId:record.executionId as string,taskId:record.taskId as string,planVersion:record.planVersion};
}
