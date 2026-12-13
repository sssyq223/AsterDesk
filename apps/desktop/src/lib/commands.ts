import { toggleSessionFastMode } from "./fast-mode-command";
import i18n from "i18next";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";
import { initialThinkingLevelForBinding, modelIdsMatch, trustedExtensionCommandName, type Mode } from "@asterdesk/shared";
import { inheritedSessionModelBinding } from "./session-model";

/**
 * First-party command execution shared by the command palette and the
 * composer "/" dispatch (D123). Builtin ids run app actions locally; other
 * ids round-trip to the plugin runtime via commandPalette/execute.
 */
export async function runPaletteCommand(commandId: string): Promise<void> {
  const store = useAppStore.getState();
  switch (commandId) {
    case "builtin.session.fast":
      await toggleSessionFastMode();
      break;
    case "builtin.session.new":
      await store.newSession();
      break;
    case "builtin.agent.compact":
      await store.compactContext();
      break;
    case "builtin.mode.agent":
    case "builtin.mode.plan":
    case "builtin.mode.goal": {
      const mode: Mode = commandId.endsWith("plan")
        ? "plan"
        : commandId.endsWith("goal")
          ? "goal"
          : "agent";
      const activeSession = store.activeSessionId
        ? store.sessions.find((session) => session.id === store.activeSessionId)
        : undefined;
      if (activeSession) {
        await store.configureActiveSession({
          mode,
          providerId: activeSession.providerId,
          modelId: activeSession.modelId,
          thinkingLevel: activeSession.thinkingLevel,
        });
      } else if (!store.activeSessionId) {
        // A slash mode belongs to this draft, not the global default. Preserve
        // any model/thinking choices already made on the empty home screen.
        const inherited = inheritedSessionModelBinding({
          draft: store.draftConfiguration,
          settings: store.settings,
          providers: store.providers,
        });
        const provider = store.providers.find((item) => item.id === inherited.providerId);
        const binding = provider?.models.find((item) => modelIdsMatch(item.id, inherited.modelId ?? ""));
        await store.configureActiveSession({
          ...store.draftConfiguration,
          mode,
          thinkingLevel: store.draftConfiguration?.thinkingLevel
            ?? initialThinkingLevelForBinding(binding, provider?.supportedThinkingLevels),
        });
      }
      break;
    }
    default: {
      // Trusted extension commands run inside the active session's sidecar
      // (spec 16 §8); without a session there is nothing to run them in.
      const extensionCommand = trustedExtensionCommandName(commandId);
      if (extensionCommand !== undefined) {
        await runExtensionCommand(extensionCommand, "");
        return;
      }
      await api.executeCommand(commandId);
    }
  }
}

export async function runExtensionCommand(name: string, args: string): Promise<void> {
  const store = useAppStore.getState();
  if (!store.activeSessionId) {
    throw new Error(i18n.t("plugins.agentExtension.commandNeedsSession"));
  }
  await api.runExtensionCommand({ sessionId: store.activeSessionId, name, args });
}
