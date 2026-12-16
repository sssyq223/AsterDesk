import { useCallback, useSyncExternalStore } from "react";

const SOUND_STORAGE_KEY = "asterdesk.assistant.soundEnabled.v1";
const SOUND_CHANGE_EVENT = "asterdesk:assistant-sound-preference";
const REMINDER_PING_EVENT = "asterdesk:assistant-reminder-ping";
const CHIME_COOLDOWN_MS = 1_500;

export type AssistantChimeKind = "reply" | "reminder" | "approval";

type ChimeGateInput = {
  enabled: boolean;
  kind: AssistantChimeKind;
  isViewingSession: boolean;
  windowFocused: boolean;
  now?: number;
  lastPlayedAt?: number;
  force?: boolean;
};

let lastPlayedTimestamp = 0;
let sharedAudioContext: AudioContext | null = null;

export function getAssistantSoundEnabled(): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    const raw = localStorage.getItem(SOUND_STORAGE_KEY);
    return raw !== "0";
  } catch {
    return true;
  }
}

export function setAssistantSoundEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SOUND_STORAGE_KEY, enabled ? "1" : "0");
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(SOUND_CHANGE_EVENT));
    }
  } catch {
    // Ignore storage write errors in restricted environments.
  }
}

export function useAssistantSoundEnabled(): [boolean, (next: boolean) => void] {
  const subscribe = useCallback((notify: () => void) => {
    if (typeof window === "undefined") return () => {};
    window.addEventListener(SOUND_CHANGE_EVENT, notify);
    window.addEventListener("storage", notify);
    return () => {
      window.removeEventListener(SOUND_CHANGE_EVENT, notify);
      window.removeEventListener("storage", notify);
    };
  }, []);
  const enabled = useSyncExternalStore(subscribe, getAssistantSoundEnabled, () => true);
  return [enabled, setAssistantSoundEnabled];
}

export function shouldPlayAssistantChime({
  enabled,
  kind,
  isViewingSession,
  windowFocused,
  now = Date.now(),
  lastPlayedAt = 0,
  force = false,
}: ChimeGateInput): boolean {
  if (force) return true;
  if (!enabled) return false;
  if (lastPlayedAt > 0 && now - lastPlayedAt < CHIME_COOLDOWN_MS) return false;
  if (kind === "reminder") return true;
  return !isViewingSession || !windowFocused;
}

const CHIME_NOTES: Record<AssistantChimeKind, ReadonlyArray<{ freq: number; offset: number; duration: number; gain: number }>> = {
  reply: [
    { freq: 523.25, offset: 0, duration: 0.16, gain: 0.045 },
    { freq: 659.25, offset: 0.075, duration: 0.22, gain: 0.05 },
  ],
  reminder: [
    { freq: 659.25, offset: 0, duration: 0.18, gain: 0.05 },
    { freq: 880.0, offset: 0.105, duration: 0.26, gain: 0.055 },
  ],
  approval: [
    { freq: 440.0, offset: 0, duration: 0.16, gain: 0.045 },
    { freq: 587.33, offset: 0.09, duration: 0.22, gain: 0.05 },
  ],
};

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new Ctor();
  }
  return sharedAudioContext;
}

export function playAssistantChime(kind: AssistantChimeKind, options?: { force?: boolean }): boolean {
  const now = Date.now();
  const force = options?.force === true;
  if (!force && !getAssistantSoundEnabled()) return false;
  if (!force && lastPlayedTimestamp > 0 && now - lastPlayedTimestamp < CHIME_COOLDOWN_MS) return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const baseTime = ctx.currentTime + 0.01;
    for (const note of CHIME_NOTES[kind]) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(note.freq, baseTime + note.offset);
      amp.gain.setValueAtTime(0.0001, baseTime + note.offset);
      amp.gain.linearRampToValueAtTime(note.gain, baseTime + note.offset + 0.015);
      amp.gain.exponentialRampToValueAtTime(0.0001, baseTime + note.offset + note.duration);
      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.start(baseTime + note.offset);
      osc.stop(baseTime + note.offset + note.duration + 0.02);
    }
    lastPlayedTimestamp = now;
    return true;
  } catch {
    return false;
  }
}

export function notifyAssistantChime(
  kind: AssistantChimeKind,
  context: { isViewingSession: boolean; windowFocused?: boolean },
): boolean {
  const now = Date.now();
  const windowFocused =
    context.windowFocused ??
    (typeof document !== "undefined" && typeof document.hasFocus === "function" ? document.hasFocus() : true);
  const allowed = shouldPlayAssistantChime({
    enabled: getAssistantSoundEnabled(),
    kind,
    isViewingSession: context.isViewingSession,
    windowFocused,
    now,
    lastPlayedAt: lastPlayedTimestamp,
  });
  if (!allowed) return false;
  return playAssistantChime(kind, { force: true });
}

export function notifyAssistantReminderPing(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(REMINDER_PING_EVENT));
}

export function subscribeAssistantReminderPing(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(REMINDER_PING_EVENT, listener);
  return () => window.removeEventListener(REMINDER_PING_EVENT, listener);
}

export function resetAssistantChimeStateForTest(): void {
  lastPlayedTimestamp = 0;
}
