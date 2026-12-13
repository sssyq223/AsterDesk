import { IPC } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export function registerTeamIpc(
  registrar: IpcRegistrar,
  getHost: () => HostProcess | null,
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
  registrar.handle(IPC.invoke.teamMessageAppend, async (input) =>
    call("team.message.append", input),
  );
}
