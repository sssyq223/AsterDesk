/** Playback of existing, persisted voice messages. Never synthesizes a reply. */
import { useSyncExternalStore } from "react";
import type {
  VoiceMessageResult,
} from "@asterdesk/shared";
import { api } from "./api";

export type SpeechReplyPhase = "idle" | "loading" | "playing" | "paused" | "error";

export type SpeechReplySnapshot = {
  messageId: string | null;
  phase: SpeechReplyPhase;
  error?: string;
  /** Clip length in seconds, once finite media metadata is available. */
  duration?: number;
  remaining?: number;
};

export type SpeechReplyAudio = Pick<
  HTMLAudioElement,
  "play" | "pause" | "onended" | "onerror"
> &
  Partial<
    Pick<HTMLAudioElement, "duration" | "currentTime" | "ontimeupdate" | "onloadedmetadata" | "ondurationchange">
  >;

export type SpeechReplyDeps = {
  load: (request: { sessionId: string; messageId: string }) => Promise<{ url: string }>;
  createAudio: (dataUrl: string) => SpeechReplyAudio;
};

export type SpeechReplyToggleInput = {
  messageId: string;
  sessionId?: string | null;
  text: VoiceMessageResult["text"];
};

const IDLE: SpeechReplySnapshot = { messageId: null, phase: "idle" };

const errorMessage = (cause: unknown, fallback: string): string =>
  cause instanceof Error && cause.message
    ? cause.message
    : typeof cause === "string" && cause
      ? cause
      : fallback;

export function createSpeechReplyController(deps: SpeechReplyDeps) {
  let snapshot: SpeechReplySnapshot = IDLE;
  let audio: SpeechReplyAudio | null = null;
  let requestSeq = 0;
  let playSeq = 0;
  let disposed = false;
  const listeners = new Set<() => void>();

  const emit = (next: SpeechReplySnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const pauseAudio = (current: SpeechReplyAudio) => {
    try {
      current.pause();
    } catch {
      // The element is already detached; nothing left to stop.
    }
  };

  const releaseAudio = () => {
    playSeq += 1;
    if (!audio) return;
    const current = audio;
    audio = null;
    current.onended = null;
    current.onerror = null;
    current.onloadedmetadata = null;
    current.ondurationchange = null;
    current.ontimeupdate = null;
    pauseAudio(current);
  };

  const stop = () => {
    requestSeq += 1;
    releaseAudio();
    if (snapshot.phase !== "idle" || snapshot.messageId !== null) emit(IDLE);
  };

  const durationFields = (current: SpeechReplyAudio) => {
    const duration = Number(current.duration);
    const position = Number(current.currentTime);
    return Number.isFinite(duration) && duration > 0
      ? { duration, remaining: Math.max(0, duration - (Number.isFinite(position) ? Math.max(0, position) : 0)) } : {};
  };

  const playAudio = async (
    current: SpeechReplyAudio,
    messageId: string,
    seq: number,
    resume = false,
  ) => {
    const attempt = ++playSeq;
    // A pending resume can itself be paused without starting another request.
    if (resume) emit({ messageId, phase: "playing", ...durationFields(current) });
    if (audio !== current || seq !== requestSeq || attempt !== playSeq) return;
    try {
      await current.play();
    } catch (cause) {
      if (audio === current && seq === requestSeq && attempt === playSeq) {
        releaseAudio();
        emit({
          messageId,
          phase: "error",
          error: errorMessage(cause, "speech playback failed"),
        });
      }
      return;
    }
    if (audio !== current || seq !== requestSeq || attempt !== playSeq) {
      // Do not pause a newer resume of this very same element.
      if (audio !== current || snapshot.phase === "paused") pauseAudio(current);
      return;
    }
    if (!resume) emit({ messageId, phase: "playing", ...durationFields(current) });
  };

  const toggle = async (input: SpeechReplyToggleInput): Promise<void> => {
    if (disposed) return;
    const { messageId } = input;
    if (snapshot.messageId === messageId) {
      if (snapshot.phase === "loading") {
        stop();
        return;
      }
      if (audio && snapshot.phase === "playing") {
        playSeq += 1;
        pauseAudio(audio);
        emit({ ...snapshot, ...durationFields(audio), phase: "paused" });
        return;
      }
      if (audio && snapshot.phase === "paused") {
        await playAudio(audio, messageId, requestSeq, true);
        return;
      }
    }
    stop();
    const seq = requestSeq;
    const text = input.text.trim();
    if (!text) {
      emit({ messageId, phase: "error", error: "empty speech text" });
      return;
    }
    emit({ messageId, phase: "loading" });
    // A subscriber may synchronously cancel or replace this request.
    if (seq !== requestSeq) return;

    let result: { url: string };
    try {
      if (!input.sessionId) throw new Error("Voice message session is unavailable");
      result = await deps.load({ sessionId: input.sessionId, messageId });
    } catch (cause) {
      if (seq === requestSeq) {
        emit({
          messageId,
          phase: "error",
          error: errorMessage(cause, "speech synthesis failed"),
        });
      }
      return;
    }
    if (seq !== requestSeq) return;
    const dataUrl = result?.url;
    if (!dataUrl) {
      emit({ messageId, phase: "error", error: "speech audio is unavailable" });
      return;
    }

    let nextAudio: SpeechReplyAudio;
    try {
      nextAudio = deps.createAudio(dataUrl);
    } catch (cause) {
      emit({
        messageId,
        phase: "error",
        error: errorMessage(cause, "speech playback failed"),
      });
      return;
    }
    audio = nextAudio;
    nextAudio.onended = () => {
      if (audio !== nextAudio || seq !== requestSeq) return;
      releaseAudio();
      emit(IDLE);
    };
    nextAudio.onerror = () => {
      if (audio !== nextAudio || seq !== requestSeq) return;
      releaseAudio();
      emit({ messageId, phase: "error", error: "speech playback failed" });
    };
    const updateDuration = () => {
      if (audio !== nextAudio || seq !== requestSeq) return;
      const fields = durationFields(nextAudio);
      if (fields.duration !== undefined && (fields.duration !== snapshot.duration || fields.remaining !== snapshot.remaining)) {
        emit({ ...snapshot, ...fields });
      }
    };
    nextAudio.onloadedmetadata = updateDuration;
    nextAudio.ondurationchange = updateDuration;
    nextAudio.ontimeupdate = () => {
      if (snapshot.phase === "playing") updateDuration();
    };
    await playAudio(nextAudio, messageId, seq);
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    toggle,
    stop,
    dispose: () => {
      disposed = true;
      stop();
      listeners.clear();
    },
  };
}

export const speechReplyController = createSpeechReplyController({
  load: (request) => api.voiceMessageSource(request),
  createAudio: (dataUrl) => new Audio(dataUrl),
});

export function useSpeechReply(): SpeechReplySnapshot {
  return useSyncExternalStore(
    speechReplyController.subscribe,
    speechReplyController.getSnapshot,
    speechReplyController.getSnapshot,
  );
}
