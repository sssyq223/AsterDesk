import { IPC } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export function registerTeamIpc(
  registrar: IpcRegistrar,
  getHost: () => HostProcess | null,
  onAddressed: () => void,
): void {
  const call = async <T>(method: string, input?: unknown): Promise<T> => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    return host.call<T>(method, input);
  };

  registrar.handle(IPC.invoke.teamCreate, async (input = {}) =>
    call("team.create", input),
  );
  registrar.handle(IPC.invoke.teamList, async () => call("team.list"));
  registrar.handle(IPC.invoke.teamGet, async (input) =>
    call("team.get", input),
  );
  registrar.handle(IPC.invoke.teamMemberAdd, async (input) =>
    call("team.member.add", input),
  );
  registrar.handle(IPC.invoke.teamMemberUpdate, async (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("team member update input is invalid");
    }
    const value = input as Record<string, unknown>;
    const teamId = typeof value.teamId === "string" ? value.teamId.trim() : "";
    const memberId = typeof value.memberId === "string" ? value.memberId.trim() : "";
    if (!teamId || !memberId) throw new Error("teamId and memberId are required");
    const result = await call<{ team: { id: string; members: Array<{ id: string }> } | null }>(
      "team.get",
      { teamId },
    );
    if (result.team?.id !== teamId || !result.team.members.some((member) => member.id === memberId)) {
      throw new Error("team member is outside the active team conversation");
    }
    return call("team.member.update", {
      teamId,
      sourceSessionId: teamId,
      memberId,
      name: typeof value.name === "string" ? value.name : undefined,
      role: typeof value.role === "string" ? value.role : undefined,
      instructions: typeof value.instructions === "string" ? value.instructions : undefined,
    });
  });
  registrar.handle(IPC.invoke.teamMessageAppend, async (input) => {
    const result = await call("team.message.append", input);
    if (input && typeof input === "object" && "targetMemberIds" in input) onAddressed();
    return result;
  });
}
