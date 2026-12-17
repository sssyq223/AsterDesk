import { useEffect, useState } from "react";
import { api } from "./api";

/** Read only local persisted media metadata; never play or synthesize audio. */
export function useVoiceMessageDuration(sessionId: string | null | undefined, messageId: string, playbackDuration?: number) {
  const [metadata, setMetadata] = useState<{
    sessionId: string; messageId: string; duration?: number; error?: string;
  }>();
  useEffect(() => {
    if (sessionId && playbackDuration !== undefined && Number.isFinite(playbackDuration) && playbackDuration > 0) {
      setMetadata({ sessionId, messageId, duration: playbackDuration });
    }
  }, [sessionId, messageId, playbackDuration]);
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let audio: HTMLAudioElement | undefined;
    const failed = (error: string) => {
      if (cancelled) return;
      setMetadata(previous => ({
        sessionId, messageId, error,
        duration: previous?.sessionId === sessionId && previous?.messageId === messageId ? previous.duration : undefined,
      }));
    };
    const release = () => {
      if (!audio) return;
      audio.onloadedmetadata = null;
      audio.ondurationchange = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audio = undefined;
    };
    const read = async () => {
      try {
        const { url } = await api.voiceMessageSource({ sessionId, messageId });
        if (cancelled) return;
        audio = new Audio();
        audio.preload = "metadata";
        const update = () => {
          if (cancelled || !audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
          setMetadata({ sessionId, messageId, duration: audio.duration });
          release();
        };
        audio.onloadedmetadata = update;
        audio.ondurationchange = update;
        audio.onerror = () => {
          failed("speech metadata unavailable");
          release();
        };
        audio.src = url;
        update();
      } catch (cause) {
        failed(cause instanceof Error ? cause.message : "speech metadata unavailable");
        release();
      }
    };
    void read();
    return () => {
      cancelled = true;
      release();
    };
  }, [sessionId, messageId]);
  return metadata?.sessionId === sessionId && metadata?.messageId === messageId ? metadata : undefined;
}
