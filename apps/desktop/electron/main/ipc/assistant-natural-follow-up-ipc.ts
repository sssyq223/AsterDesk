import { IPC } from "@asterdesk/shared/protocol";
import type { AssistantNaturalFollowUpSnapshot } from "@asterdesk/shared";
import type { IpcRegistrar } from "./types";

/** Event-only registration: not reachable through the plugin invoke map or remote router. */
export function registerAssistantNaturalFollowUpIpc(
  registrar: IpcRegistrar,
  assistant: { naturalFollowUp(input: unknown): Promise<AssistantNaturalFollowUpSnapshot> },
) {
  registrar.handleWithEvent(IPC.invoke.assistantNaturalFollowUp, async (event, input: unknown) => {
    registrar.assertMainWindowSender(event);
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw Object.assign(Error("PERMISSION_DENIED: natural follow-up controls require the native main frame"), { errorCode: "PERMISSION_DENIED" });
    }
    return assistant.naturalFollowUp(input);
  });
}
