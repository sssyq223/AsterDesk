/**
 * Assistant reply speech playback.
 *
 * One synthesized clip plays at a time and every reply's play button reads
 * the same external store, so starting another reply (or clicking the same
 * button again) stops what is playing. The host returns a bounded
 * `dataUrl` (<= 8 MiB, see MAX_SPEECH_TTS_DATA_URL_BYTES) for the clip; the
 * renderer only ever plays that payload and never reads files itself.
 */
import { useSyncExternalStore } from "react";
import type {
  SpeechSynthesizeRequest,
  SpeechSynthesizeResult,
} from "@asterdesk/shared";
import { api } from "./api";

export type SpeechReplyPhase = "idle" | "loading" | "playing" | "error";

export type SpeechReplySnapshot = {
  messageId: string | null;
  phase: SpeechReplyPhase;
  error?: string;
};

export type SpeechReplyAudio = Pick<
  HTMLAudioElement,
  "play" | "pause" | "onended" | "onerror"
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
  const listeners = new Set<() => void>();

  const emit = (next: SpeechReplySnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const releaseAudio = () => {
    if (!audio) return;
    const current = audio;
    audio = null;
    current.onended = null;
    current.onerror = null;
    try {
      current.pause();
    } catch {
      // The element is already detached; nothing left to stop.
    }
  };

  const stop = () => {
    requestSeq += 1;
    releaseAudio();
    if (snapshot.phase !== "idle" || snapshot.messageId !== null) emit(IDLE);
  };

  const toggle = async (input: SpeechReplyToggleInput): Promise<void> => {
    const { messageId } = input;
    if (
      snapshot.messageId === messageId &&
      (snapshot.phase === "loading" || snapshot.phase === "playing")
    ) {
      stop();
      return;
    }
    stop();
    const seq = requestSeq;
    const text = input.text.trim();
    if (!text) {
      emit({ messageId, phase: "error", error: "empty speech text" });
      return;
    }
    emit({ messageId, phase: "loading" });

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
      audio = null;
      emit(IDLE);
    };
    nextAudio.onerror = () => {
      if (audio !== nextAudio || seq !== requestSeq) return;
      audio = null;
      emit({ messageId, phase: "error", error: "speech playback failed" });
    };
    try {
      await nextAudio.play();
    } catch (cause) {
      if (audio === nextAudio && seq === requestSeq) {
        audio = null;
        nextAudio.onended = null;
        nextAudio.onerror = null;
        emit({
          messageId,
          phase: "error",
          error: errorMessage(cause, "speech playback failed"),
        });
      }
      return;
    }
    if (audio !== nextAudio || seq !== requestSeq) {
      // A newer request or stop won while play() was pending.
      try {
        nextAudio.pause();
      } catch {
        // Already stopped by the newer request.
      }
      return;
    }
    emit({ messageId, phase: "playing" });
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
