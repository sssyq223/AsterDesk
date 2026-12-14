import { LIVE_VOICE_PLUGIN_ID, voicePluginActive } from "../../../../electron/shared/live-voice-plugin";
import { useAppStore } from "../../../stores/app-store";

export function useVoicePlugin(): boolean {
  return useAppStore((state) => voicePluginActive(
    state.plugins.find((plugin) => plugin.id === LIVE_VOICE_PLUGIN_ID),
    state.workspace?.path,
  ));
}
