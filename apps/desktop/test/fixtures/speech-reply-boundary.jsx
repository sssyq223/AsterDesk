import { create } from "zustand";
export const useAppStore = create(() => ({ settings: { theme: "light" }, projects: [], sessions: [], runningSessions: {}, agentStatuses: {}, toasts: [], showToast() {} }));
export const requests = [];
export const saves = [];
let deferred = false;
let pending = [];
const result = { url: "app-file://voice/session-one/reply-one" };
let audioConfig = null;
export const api = {
  getSettings: async () => ({ assistantPersona: "", defaultProviderId: "p", defaultModelId: "m" }),
  assistantSnapshot: async () => ({ primarySessionId: "assistant", sessions: [] }),
  assistantOpen: async () => ({ sessionId: "assistant" }),
  getSession: async () => ({ session: { id: "assistant", mode: "agent", permissionMode: "ask", thinkingLevel: "off" } }),
  listProviders: async () => ({ providers: [] }),
  getAudioConfig: async () => audioConfig,
  setAudioConfig: async (input) => {
    saves.push(input);
    if (!input) return audioConfig = null;
    const { apiKey, ...config } = input;
    return audioConfig = { ...config, hasKey: Boolean(apiKey || audioConfig?.hasKey) };
  },
  searchAudioVoices: async () => [{ id: "933563129e564b19a115bedd57b7406a", name: "Sarah", sampleUrl: "https://platform.r2.fish.audio/task/265105e4556b4c0f906b0f426de988da.mp3" }],
  voiceMessageSource(request) {
    requests.push(request);
    return deferred ? new Promise(resolve => { pending.push(resolve); }) : Promise.resolve(result);
  },
};
export function deferSynthesis(value) { deferred = value; }
export function resolveSynthesis() { const current = pending; pending = []; current.forEach(resolve => resolve(result)); }
export const clips = [];
let metadataDuration = 65.2;
export function setMetadataDuration(value) { metadataDuration = value; }
export class FixtureAudio {
  currentTime = 0;
  duration = 65.2;
  paused = true;
  plays = 0;
  onended = null;
  onerror = null;
  onloadedmetadata = null;
  ondurationchange = null;
  ontimeupdate = null;
  removeAttribute(name) { if (name === "src") this.src = ""; }
  load() {}
  constructor(src) { this.src = src; if (!src) this.duration = metadataDuration; clips.push(this); }
  async play() { this.paused = false; this.plays += 1; }
  pause() { this.paused = true; }
}
window.Audio = FixtureAudio;
