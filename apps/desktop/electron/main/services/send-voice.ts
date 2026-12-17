import { parseVoiceMessageResult, type VoiceMessageResult } from "@asterdesk/shared";
import type { SpeechService } from "./speech-service";

/** The session identity comes from the trusted local-tool envelope, never args. */
export function createSendVoiceTool(options: {
  isAssistantSession: (sessionId: string) => Promise<boolean>;
  speech: Pick<SpeechService, "synthesize">;
}) {
  return async ({ sessionId, args }: { sessionId: string; args: unknown }) => {
    if (!(await options.isAssistantSession(sessionId))) {
      throw Object.assign(new Error("send_voice is only available to the personal assistant"), {
        errorCode: "PERMISSION_DENIED",
      });
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new Error("send_voice requires an object containing text");
    }
    const input = args as Record<string, unknown>;
    if (Object.keys(input).some((key) => key !== "text") ||
        typeof input.text !== "string" || !input.text.trim() || input.text.length > 16000) {
      throw new Error("send_voice requires text between 1 and 16000 characters");
    }
    const text = input.text.trim();
    const audio = await options.speech.synthesize({ sessionId, text, dedicatedAudio: true });
    if (!parseVoiceMessageResult({ kind: "voice_message", version: 1, ...audio, text })) {
      throw new Error("Speech synthesis did not return playable audio");
    }
    const details: VoiceMessageResult = {
      kind: "voice_message", version: 1, path: audio.path, mimeType: audio.mimeType, text,
    };
    // Keep the model receipt small. Never persist data URLs or provider credentials.
    return { ok: true, content: details };
  };
}
