import { describe, expect, it } from "vitest";
import type { SpeechBinding } from "@asterdesk/shared";
import {
  fishAudioCall,
  openaiAudioCall,
  openaiChatAudioCall,
  runBuiltinSpeech,
} from "./adapters.js";
import { assertSameOrigin } from "./http.js";

const transcribe: SpeechBinding = {
  providerId: "openai",
  modelId: "whisper-1",
  protocol: "openai_audio",
};

const tts: SpeechBinding = {
  providerId: "openai",
  modelId: "tts-1",
  protocol: "openai_audio",
  voice: "alloy",
  format: "mp3",
};

const chatTts: SpeechBinding = {
  providerId: "xiaomi",
  modelId: "mimo-v2.5-tts",
  protocol: "openai_chat_audio",
  voice: "Chloe",
  format: "wav",
  extra: { style: "Bright and bouncy." },
};

describe("builtin speech adapters", () => {
  it("builds OpenAI transcription multipart", () => {
    const call = openaiAudioCall(
      { role: "transcribe", binding: transcribe, language: "en" },
      { baseUrl: "https://api.openai.com/v1" },
    );
    expect(call.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(call.body).toMatchObject({
      type: "multipart",
      fileField: "file",
      fields: { model: "whisper-1", language: "en" },
    });
  });

  it("builds OpenAI speech JSON", () => {
    const call = openaiAudioCall(
      { role: "synthesize", binding: tts, text: "hello" },
      { baseUrl: "https://api.openai.com/v1" },
    );
    expect(call.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(call.body).toMatchObject({
      type: "json",
      value: { model: "tts-1", input: "hello", voice: "alloy", response_format: "mp3" },
    });
  });

  it("builds MIMO-style chat audio", () => {
    const call = openaiChatAudioCall(
      { role: "synthesize", binding: chatTts, text: "I passed!" },
      { baseUrl: "https://api.xiaomimimo.com/v1" },
    );
    expect(call.url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
    expect(call.body).toMatchObject({
      type: "json",
      value: {
        model: "mimo-v2.5-tts",
        audio: { format: "wav", voice: "Chloe" },
      },
    });
  });

  it("transcribes through a mock OpenAI Audio server", async () => {
    const result = await runBuiltinSpeech(
      {
        role: "transcribe",
        binding: transcribe,
        audio: { filename: "a.wav", mimeType: "audio/wav", bytes: new Uint8Array([1, 2, 3]) },
      },
      {
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        fetchImpl: async (url, init) => {
          expect(String(url)).toContain("/audio/transcriptions");
          expect((init?.headers as Headers).get("Authorization")).toBe("Bearer sk-test");
          expect(init?.body).toBeInstanceOf(FormData);
          return new Response(JSON.stringify({ text: "hello world" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    expect(result).toEqual({ kind: "text", text: "hello world" });
  });

  it("decodes chat-audio base64", async () => {
    const wav = Buffer.from("RIFF").toString("base64");
    const result = await runBuiltinSpeech(
      { role: "synthesize", binding: chatTts, text: "hi" },
      {
        baseUrl: "https://api.xiaomimimo.com/v1",
        apiKey: "mimo",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { audio: { data: wav } } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(result.kind).toBe("audio");
    if (result.kind === "audio") {
      expect(Buffer.from(result.bytes).toString()).toBe("RIFF");
    }
  });

  it("builds Fish Audio TTS JSON with a model header", () => {
    const fish: SpeechBinding = {
      providerId: "fish",
      modelId: "s3-pro-free",
      protocol: "fish_audio",
      voice: "41fc87b445ac4bedbbe26c8236d64c0b",
    };
    const call = fishAudioCall(
      { role: "synthesize", binding: fish, text: "你好" },
      { baseUrl: "https://api.fish.audio" },
    );
    expect(call.url).toBe("https://api.fish.audio/v1/tts");
    expect(call.headers).toEqual({ model: "s3-pro-free" });
    expect(call.parse).toBe("bytes");
    expect(call.body).toMatchObject({
      type: "json",
      value: { text: "你好", format: "mp3", reference_id: "41fc87b445ac4bedbbe26c8236d64c0b" },
    });
  });

  it("accepts a Fish Audio base URL that already ends in /v1", () => {
    const fish: SpeechBinding = {
      providerId: "fish",
      modelId: "s3-pro-free",
      protocol: "fish_audio",
      format: "wav",
    };
    const call = fishAudioCall(
      { role: "synthesize", binding: fish, text: "hi" },
      { baseUrl: "https://api.fish.audio/v1" },
    );
    expect(call.url).toBe("https://api.fish.audio/v1/tts");
    expect(call.body).toMatchObject({
      type: "json",
      value: { text: "hi", format: "wav" },
    });
    if (call.body?.type === "json") {
      expect(call.body.value).not.toHaveProperty("reference_id");
    }
  });

  it("rejects Fish Audio transcription", () => {
    expect(() =>
      fishAudioCall(
        { role: "transcribe", binding: { ...tts, protocol: "fish_audio" } },
        { baseUrl: "https://api.fish.audio" },
      ),
    ).toThrow(/does not transcribe/);
  });

  it("synthesizes through a mock Fish Audio server", async () => {
    const fish: SpeechBinding = {
      providerId: "fish",
      modelId: "s3-pro-free",
      protocol: "fish_audio",
      voice: "voice-1",
    };
    const result = await runBuiltinSpeech(
      { role: "synthesize", binding: fish, text: "hello" },
      {
        baseUrl: "https://api.fish.audio",
        apiKey: "fish-test",
        fetchImpl: async (url, init) => {
          expect(String(url)).toBe("https://api.fish.audio/v1/tts");
          expect((init?.headers as Headers).get("Authorization")).toBe("Bearer fish-test");
          expect((init?.headers as Headers).get("model")).toBe("s3-pro-free");
          expect(JSON.parse(String(init?.body))).toMatchObject({
            text: "hello",
            format: "mp3",
            reference_id: "voice-1",
          });
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          });
        },
      },
    );
    expect(result.kind).toBe("audio");
    if (result.kind === "audio") {
      expect(result.mimeType).toBe("audio/mpeg");
      expect(Array.from(result.bytes)).toEqual([1, 2, 3, 4]);
    }
  });

  it("rejects an unknown protocol", async () => {
    await expect(
      runBuiltinSpeech(
        {
          role: "synthesize",
          binding: { ...tts, protocol: "elevenlabs" },
          text: "hi",
        },
        { baseUrl: "https://api.openai.com/v1" },
      ),
    ).rejects.toMatchObject({ errorCode: "SPEECH_PROTOCOL_UNSUPPORTED" });
  });
});

describe("assertSameOrigin", () => {
  it("allows the provider origin", () => {
    expect(() =>
      assertSameOrigin("https://api.openai.com/v1", "https://api.openai.com/v1/audio/speech"),
    ).not.toThrow();
  });

  it("rejects a different origin", () => {
    expect(() => assertSameOrigin("https://api.openai.com/v1", "https://evil.test/x")).toThrow(
      /provider origin/,
    );
  });
});

