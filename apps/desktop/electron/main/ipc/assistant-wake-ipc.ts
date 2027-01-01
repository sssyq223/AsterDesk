import { IPC } from "@asterdesk/shared/protocol";
import type { AssistantWakeSnapshot } from "@asterdesk/shared";
import type { IpcRegistrar } from "./types";

/** Paid autonomous model consent is native-owner-only, never a plugin invoke. */
export function registerAssistantWakeIpc(
  registrar: IpcRegistrar,
  assistant: { wakeRequest(input: unknown): Promise<AssistantWakeSnapshot> },
) {
  registrar.handleWithEvent(IPC.invoke.assistantWake, async (event, input: unknown) => {
    registrar.assertMainWindowSender(event);
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw Object.assign(Error("PERMISSION_DENIED: wake controls require the native main frame"), { errorCode: "PERMISSION_DENIED" });
    }
    return assistant.wakeRequest(input);
  });
}
