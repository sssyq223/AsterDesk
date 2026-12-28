import type { ExpertAdmission } from "./expert-supervisor";
export { expertProcesses } from "./expert-supervisor";
import type { ProjectRecord, SessionExpertBinding, SessionExpertChoice } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";

type ExpertHost = Pick<HostProcess, "call">;

function bindingOf(binding: SessionExpertBinding): SessionExpertBinding {
  const { pluginId, expertId, boundVersion } = binding ?? {};
  if (![pluginId, expertId, boundVersion].every(value => typeof value === "string" && value.trim())) {
    throw new Error("Invalid expert binding");
  }
  return { pluginId, expertId, boundVersion };
}

export function expertSessionInput(input: Record<string, unknown> & { binding: SessionExpertBinding }) {
  const { title, projectPath, providerId, modelId, mode, thinkingLevel, binding } = input;
  return { title, projectPath, providerId, modelId, mode, thinkingLevel, binding: bindingOf(binding) };
}

export async function listSessionExperts(host: ExpertHost, projectPath: unknown) {
  let projectId: string | null = null;
  if (projectPath != null) {
    if (typeof projectPath !== "string" || !projectPath.trim()) return { experts: [] };
    const { projects } = await host.call<{ projects: ProjectRecord[] }>("projects.list");
    const project = projects.find(row => row.path === projectPath);
    if (!project || !Number.isSafeInteger(project.id) || project.id <= 0) return { experts: [] };
    projectId = String(project.id);
  }
  const { experts } = await host.call<{ experts: SessionExpertChoice[] }>("experts.list", { projectId });
  return { experts: experts.map(({ binding, label, description }) => ({
    binding: bindingOf(binding), label, ...(description ? { description } : {}),
  })) };
}

/** Only the host can supply the pinned prompt. A missing response is not an unbound session. */
export async function expertForTurn(host: ExpertHost, sessionId: string) {
  const { expert } = await host.call<{ expert: ExpertAdmission | null }>(
    "experts.forTurn", { sessionId },
  );
  if (expert === null) return undefined;
  if (typeof expert?.prompt !== "string" || (!expert.execution && !expert.resources && !expert.prompt.trim())) throw new Error("Invalid expert prompt");
  return { binding: bindingOf(expert.binding), prompt: expert.prompt,
    ...(expert.execution ? { execution: expert.execution } : {}),
    ...(expert.resources ? { resources: expert.resources } : {}),
  };
}
