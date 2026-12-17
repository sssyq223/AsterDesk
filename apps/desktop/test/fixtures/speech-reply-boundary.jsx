import { create } from "zustand";

export const binding = { providerId: "fixture", protocol: "fish_audio", modelId: "fixture" };
export const useAppStore = create(() => ({
  settings: { speech: { synthesize: binding }, theme: "light" },
  projects: [], sessions: [], toasts: [],
  showToast() {},
}));

export const requests = [];
let deferred = false;
let resolvePending;
const result = { dataUrl: "data:audio/wav;base64,AAAA", mimeType: "audio/wav", path: "fixture.wav" };
export const api = {
  speechSynthesize(request) {
    requests.push(request);
    return deferred ? new Promise((resolve) => { resolvePending = resolve; }) : Promise.resolve(result);
  },
};
export function deferSynthesis(value) { deferred = value; }
export function resolveSynthesis() { resolvePending?.(result); resolvePending = undefined; }

// The media device and host IPC are the only playback boundaries replaced.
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
