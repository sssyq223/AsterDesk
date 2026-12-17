import { create } from "zustand";
export const useAppStore = create(() => ({ settings: { theme: "light" }, projects: [], sessions: [], toasts: [], showToast() {} }));
export const requests = [];
export const saves = [];
let deferred = false;
let resolvePending;
const result = { url: "app-file://voice/session-one/reply-one" };
let audioConfig = null;
export const api = {
  getAudioConfig: async () => audioConfig,
  setAudioConfig: async (input) => {
    saves.push(input);
    if (!input) return audioConfig = null;
    const { apiKey, ...config } = input;
    return audioConfig = { ...config, hasKey: Boolean(apiKey || audioConfig?.hasKey) };
  },
  searchAudioVoices: async () => [{ id: "933563129e564b19a115bedd57b7406a", name: "Sarah" }],
  voiceMessageSource(request) {
    requests.push(request);
    return deferred ? new Promise(resolve => { resolvePending = resolve; }) : Promise.resolve(result);
  },
};
export function deferSynthesis(value) { deferred = value; }
export function resolveSynthesis() { resolvePending?.(result); resolvePending = undefined; }
export const clips = [];
export class FixtureAudio {
  currentTime = 0;
  duration = 65.2;
  paused = true;
  plays = 0;
  onended = null;
  onerror = null;
  onloadedmetadata = null;
  ondurationchange = null;
  constructor(src) { this.src = src; clips.push(this); }
  async play() { this.paused = false; this.plays += 1; }
  pause() { this.paused = true; }
}
window.Audio = FixtureAudio;
