import { IPC, type NotificationSound } from "@asterdesk/shared";
import type { IpcRegistrar } from "./types";

/** Audio capabilities are only available to the trusted main-window renderer. */
export function registerNotificationSoundIpc(deps: {
  registrar: IpcRegistrar;
  choose(): Promise<NotificationSound | null>;
  preview(input: unknown): Promise<void>;
  stop(): void;
}) {
  const { registrar } = deps;
  registrar.handleWithEvent(IPC.invoke.notificationSoundChoose, async event => {
    registrar.assertMainWindowSender(event);
    return deps.choose();
  });
  registrar.handleWithEvent(IPC.invoke.notificationSoundPreview, async (event, input: unknown) => {
    registrar.assertMainWindowSender(event);
    await deps.preview(input);
    return { ok: true };
  });
  registrar.handleWithEvent(IPC.invoke.notificationSoundStop, async event => {
    registrar.assertMainWindowSender(event);
    deps.stop();
    return { ok: true };
  });
}
