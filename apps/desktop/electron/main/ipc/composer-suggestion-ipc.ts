import type { WebContents } from "electron";
import { IPC } from "@asterdesk/shared";
import { PLUGIN_COMPOSER_SUGGESTION_REFUSALS } from "@asterdesk/plugin-sdk";
import type { ComposerSuggestionRelay } from "../services/composer-suggestion";
import type { VisibleSession } from "../services/visible-session";
import type { IpcRegistrar } from "./types";

export function registerComposerSuggestionIpc(
  registrar: IpcRegistrar, visible: VisibleSession, relay: ComposerSuggestionRelay,
) {
  let owner: WebContents | undefined;
  const reset = () => {
    owner?.off("destroyed", reset);
    owner?.off("did-start-loading", reset);
    owner?.off("render-process-gone", reset);
    owner = undefined;
    visible.set(null);
    relay.dispose();
  };
  registrar.handleWithEvent(IPC.invoke.pluginComposerActiveSession, async (event, input: unknown) => {
    registrar.assertMainWindowSender(event);
    if (owner !== event.sender) {
      if (owner) reset();
      owner = event.sender;
      owner.once("destroyed", reset);
      owner.once("did-start-loading", reset);
      owner.once("render-process-gone", reset);
    }
    visible.set(input);
    relay.noteVisibleSession();
    if (input && typeof input === "object" && "restorePrediction" in input && input.restorePrediction === true) {
      const target = visible.snapshot();
      const allowed = await relay.canRestorePrediction?.();
      return { ok: true, restorePrediction: !!allowed && !!target && visible.snapshot() === target && owner === event.sender };
    }
    return { ok: true };
  });
  registrar.handleWithEvent(IPC.invoke.pluginComposerSuggestionResult, async (event, input: unknown) => {
    registrar.assertMainWindowSender(event);
    if (event.sender !== owner || !input || typeof input !== "object") return { ok: false };
    const { requestId, shown, reason, retained, action, sessionId } = input as Record<string, unknown>;
    if (typeof requestId !== "string" || !requestId || requestId.length > 128 || typeof shown !== "boolean") {
      return { ok: false };
    }
    if (action !== undefined) {
      if (action !== "regenerate" || shown || retained !== undefined || typeof sessionId !== "string" ||
          !sessionId.trim() || sessionId.length > 128) return { ok: false };
      return { ok: await relay.regenerate(sessionId, requestId) };
    }
    if (retained !== undefined && typeof retained !== "boolean") return { ok: false };
    const refusal = PLUGIN_COMPOSER_SUGGESTION_REFUSALS.find((item) => item === reason);
    return { ok: relay.settle({ requestId, shown, retained, ...(refusal ? { reason: refusal } : {}) }) };
  });
}
