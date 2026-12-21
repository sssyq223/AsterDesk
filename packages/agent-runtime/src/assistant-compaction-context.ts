import type { RuntimeHost } from "./host-client.js";

const CONTEXT_LIMIT = 24_000;

type AssistantCompactionContextInput = {
  projectPath?: string;
  projectMemory?: string;
  projectPulse?: unknown;
  recentMemory?: unknown;
};

function serialized(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export function formatAssistantCompactionContext(
  input: AssistantCompactionContextInput,
): string | undefined {
  const payload: Record<string, unknown> = {};
  const hasSource = Boolean(input.projectMemory?.trim()) ||
    input.projectPulse !== undefined || input.recentMemory !== undefined;
  if (!hasSource) return undefined;
  if (input.projectPath?.trim()) payload.projectPath = input.projectPath.trim();
  if (input.projectMemory?.trim()) payload.projectMemory = input.projectMemory.trim();
  if (input.projectPulse !== undefined) payload.projectPulse = input.projectPulse;
  if (input.recentMemory !== undefined) payload.recentMemory = input.recentMemory;
  const text = serialized(payload);
  return text ? text.slice(0, CONTEXT_LIMIT) : undefined;
}

/**
 * Read bounded, Host-authorized context immediately before assistant
 * compaction. Each source is independent: a missing grant or a stale RPC must
 * not prevent the transcript checkpoint from being generated.
 */
export async function loadAssistantCompactionContext(
  host: RuntimeHost,
  sessionId: string,
  projectPath: string | undefined,
  projectMemory?: string,
): Promise<string | undefined> {
  const normalizedProjectPath = projectPath?.trim();
  const [pulse, recentMemory] = await Promise.allSettled([
    normalizedProjectPath
      ? host.call("memory.assistantProjectPulse", {
          sessionId,
          projectPath: normalizedProjectPath,
          limit: 20,
        }, 3_000)
      : Promise.resolve(undefined),
    host.call("memory.assistantRecent", {
      sessionId,
      days: 7,
      limit: 30,
    }, 3_000),
  ]);

  return formatAssistantCompactionContext({
    projectPath: normalizedProjectPath,
    projectMemory,
    ...(pulse.status === "fulfilled" && pulse.value !== undefined ? { projectPulse: pulse.value } : {}),
    ...(recentMemory.status === "fulfilled" ? { recentMemory: recentMemory.value } : {}),
  });
}
