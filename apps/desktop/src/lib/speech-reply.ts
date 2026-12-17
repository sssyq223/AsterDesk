/**
 * Assistant reply speech playback.
 *
 * One synthesized clip plays at a time and every reply's play button reads
 * the same external store. The active control pauses/resumes the same clip;
 * starting another reply stops it. The host returns a bounded
 * `dataUrl` (<= 8 MiB, see MAX_SPEECH_TTS_DATA_URL_BYTES) for the clip; the
 * renderer only ever plays that payload and never reads files itself.
 */
import { useSyncExternalStore } from "react";
import type {
  SpeechSynthesizeRequest,
  SpeechSynthesizeResult,
} from "@asterdesk/shared";
import { api } from "./api";

export type SpeechReplyPhase = "idle" | "loading" | "playing" | "paused" | "error";

export type SpeechReplySnapshot = {
  messageId: string | null;
  phase: SpeechReplyPhase;
  error?: string;
  /** Clip length in seconds, once finite media metadata is available. */
  duration?: number;
};

export type SpeechReplyAudio = Pick<
  HTMLAudioElement,
  "play" | "pause" | "onended" | "onerror"
> &
  Partial<
    Pick<HTMLAudioElement, "duration" | "onloadedmetadata" | "ondurationchange">
  >;

export type SpeechReplyDeps = {
  synthesize: (
    request: SpeechSynthesizeRequest,
  ) => Promise<SpeechSynthesizeResult>;
  createAudio: (dataUrl: string) => SpeechReplyAudio;
};

export type SpeechReplyToggleInput = {
  messageId: string;
  sessionId?: string | null;
  text: string;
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
    pauseAudio(current);
  };

  const stop = () => {
    requestSeq += 1;
    releaseAudio();
    if (snapshot.phase !== "idle" || snapshot.messageId !== null) emit(IDLE);
  };

  const durationFields = (current: SpeechReplyAudio) =>
    typeof current.duration === "number" &&
    Number.isFinite(current.duration) && current.duration > 0
      ? { duration: current.duration }
      : {};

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
        emit({ ...snapshot, phase: "paused" });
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

    let result: SpeechSynthesizeResult;
    try {
      result = await deps.synthesize({
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        text,
      });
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
    const dataUrl = result?.dataUrl;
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
      if (fields.duration !== undefined && fields.duration !== snapshot.duration) {
        emit({ ...snapshot, ...fields });
      }
    };
    nextAudio.onloadedmetadata = updateDuration;
    nextAudio.ondurationchange = updateDuration;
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
  synthesize: (request) => api.speechSynthesize(request),
  createAudio: (dataUrl) => new Audio(dataUrl),
});

export function useSpeechReply(): SpeechReplySnapshot {
  return useSyncExternalStore(
    speechReplyController.subscribe,
    speechReplyController.getSnapshot,
    speechReplyController.getSnapshot,
  );
}
