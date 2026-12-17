import { IPC, parseAudioConfig } from "@asterdesk/shared";
import type { SpeechService } from "../services/speech-service";
import type { IpcRegistrar } from "./types";
import { searchFishVoices } from "../services/fish-voice-catalog";

export function registerSpeechIpc({
  registrar,
  speech,
}: {
  registrar: IpcRegistrar;
  speech: SpeechService;
}): void {
  const { handle } = registrar;
  handle(IPC.invoke.audioConfigGet, () => speech.getAudioConfig());
  handle(IPC.invoke.audioVoiceSearch, (input: unknown) => searchFishVoices(input));
  handle(IPC.invoke.audioConfigSet, (input: unknown) => speech.setAudioConfig(input === null ? null : parseAudioConfig(input)));
  handle(IPC.invoke.voiceMessageRead, async (input: unknown) => {
    if (!input || typeof input !== "object" || !("sessionId" in input) || !("messageId" in input) ||
        typeof input.sessionId !== "string" || typeof input.messageId !== "string") throw new Error("Invalid voice message identity");
    return speech.voiceMessageSource({ sessionId: input.sessionId, messageId: input.messageId });
  });
  handle(IPC.invoke.speechGetStatus, () => speech.status());
  handle(IPC.invoke.speechTranscribe, (input: Record<string, unknown> = {}) =>
    speech.transcribe({
      sessionId: typeof input.sessionId === "string" ? input.sessionId : null,
      path: String(input.path ?? ""),
      ...(typeof input.mimeType === "string" ? { mimeType: input.mimeType } : {}),
      ...(typeof input.language === "string" ? { language: input.language } : {}),
    }),
  );
  handle(IPC.invoke.speechSynthesize, (input: Record<string, unknown> = {}) =>
    speech.synthesize({
      sessionId: typeof input.sessionId === "string" ? input.sessionId : null,
      text: String(input.text ?? ""),
      ...(typeof input.voice === "string" ? { voice: input.voice } : {}),
      ...(typeof input.format === "string" ? { format: input.format } : {}),
    }),
  );
}
