import { BUILTIN_SPEECH_PROTOCOL_IDS, type BuiltinSpeechProtocolId } from "./types/speech.js";

/** Audio settings are stored by the host, independently of chat providers. */
export type AudioConfig = {
  endpoint: string;
  protocol: BuiltinSpeechProtocolId;
  modelId: string;
  voice?: string;
};
export type AudioConfigPublic = AudioConfig & { hasKey: boolean };
export type AudioConfigInput = AudioConfig & { apiKey?: string };
export type VoiceMessageResult = {
  kind: "voice_message";
  version: 1;
  path: string;
  mimeType: string;
  text: string;
};
export function voiceMessageFromTool(message: { toolName?: string; toolStatus?: string; isError?: boolean; toolResult?: unknown }): VoiceMessageResult | null {
  if (message.toolName !== "send_voice" || message.toolStatus !== "success" || message.isError) return null;
  const result = message.toolResult;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;
  return parseVoiceMessageResult(record.structuredResult ?? record.details);
}

export const VOICE_AUDIO_MIME_TYPES = ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg", "audio/flac", "audio/mp4", "audio/webm"] as const;
export const MAX_VOICE_AUDIO_BYTES = 25_000_000;

export function parseAudioConfig(value: unknown): AudioConfigInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid audio configuration");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => !["endpoint", "protocol", "modelId", "voice", "apiKey"].includes(key))) throw new Error("Unknown audio configuration field");
  const string = (field: string, max: number, required = false) => {
    const item = raw[field];
    if (item === undefined && !required) return undefined;
    if (typeof item !== "string" || item.length > max || (required && !item.trim())) throw new Error(`Invalid audio ${field}`);
    return item.trim();
  };
  const endpoint = string("endpoint", 2048, true)!;
  const url = new URL(endpoint);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid audio endpoint");
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Audio endpoints require HTTPS except on loopback");
  const protocol = string("protocol", 64, true)!;
  if (!(BUILTIN_SPEECH_PROTOCOL_IDS as readonly string[]).includes(protocol)) throw new Error("Unsupported audio protocol");
  const modelId = string("modelId", 256, true)!;
  const voice = string("voice", 64);
  const apiKey = string("apiKey", 8192);
  return { endpoint: url.toString().replace(/\/+$/, ""), protocol: protocol as BuiltinSpeechProtocolId, modelId,
    ...(voice ? { voice } : {}), ...(apiKey !== undefined ? { apiKey } : {}) };
}

/** Accept only the versioned audio payload, never an arbitrary media URL. */
export function parseVoiceMessageResult(value: unknown): VoiceMessageResult | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "voice_message" || raw.version !== 1 || typeof raw.path !== "string" || !raw.path || raw.path.length > 4096 ||
      typeof raw.mimeType !== "string" || !(VOICE_AUDIO_MIME_TYPES as readonly string[]).includes(raw.mimeType) ||
      typeof raw.text !== "string" || !raw.text.trim() || raw.text.length > 16000) return null;
  return { kind: "voice_message", version: 1, path: raw.path, mimeType: raw.mimeType, text: raw.text };
}
