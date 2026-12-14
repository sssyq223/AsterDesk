import { isActiveInProject, type PluginSummary } from "@asterdesk/shared";

export const LIVE_VOICE_PLUGIN_ID = "pi.live-voice";
export type VoicePlugin = Pick<PluginSummary, "id" | "source" | "bundled" | "enabled" | "scope" | "status">;

export function voicePluginActive(plugin: VoicePlugin | undefined, path?: string | null): boolean {
  return plugin?.id === LIVE_VOICE_PLUGIN_ID && plugin.bundled === true &&
    plugin.source === "builtin" && plugin.status === "ready" && isActiveInProject(plugin, path);
}
