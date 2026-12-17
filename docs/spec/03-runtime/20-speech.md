# 20. Host speech

> Source of truth: `packages/shared/src/types/speech.ts`,
> `packages/agent-runtime/src/speech/`,
> `apps/desktop/electron/main/services/speech-service.ts`.
> ADR: [0281-host-speech-capability](../../adr/0281-host-speech-capability.md).

## 1. Capability

Independent of chat streams and the model picker:

```
transcribe({ sessionId, path, mimeType?, language? }) → { text }
synthesize({ sessionId, text, voice?, format? }) → { path, mimeType, dataUrl? }
```

Input is a session-scratch file path. Output audio is written to that session's
scratch. The renderer never receives a provider secret. TTS `dataUrl` (the same
synthesized clip as a bounded data URL, omitted when the file is larger than
8 MiB) is the one audio payload allowed across IPC so a reply can play in the
app; ADR 0306. Input is capped at 25 MiB (`SPEECH_INPUT_TOO_LARGE`).

## 2. Bindings

`AppSettings.speech` is optional and does not bump the storage schema:

```
{
  transcribe?: { providerId, modelId, protocol, voice?, format?, path?, extra? }
  synthesize?: { providerId, modelId, protocol, voice?, format?, path?, extra? }
}
```

Protocol ids match `^[a-z][a-z0-9._-]{0,63}$`. Absent/empty speech is a valid
unconfigured state. Desktop voice replies consume the synthesis binding
(ADR 0306); plugins and IPC consumers retain the independent capability.

## 3. Built-in protocols

| id | transcribe | synthesize |
|---|---|---|
| `openai_audio` | `POST {baseUrl}/audio/transcriptions` multipart | `POST {baseUrl}/audio/speech` JSON |
| `openai_chat_audio` | unsupported | `POST {baseUrl}/chat/completions` with `audio:{format,voice}`; read `choices.0.message.audio.data` |
| `fish_audio` | unsupported | `POST {baseUrl}/v1/tts` JSON with `model` header, `text`, `format` (default `mp3`), optional `reference_id` from `voice`; raw audio bytes |

Local OpenAI-Audio-compatible servers use an `openai_compatible` provider and
`openai_audio`. Suggested models: OpenAI `whisper-1` / `tts-1`, Groq
`whisper-large-v3`, Xiaomi `mimo-v2.5-tts`. Fish Audio (`api.fish.audio`)
uses the built-in `fish_audio` protocol: any provider whose key is a Fish
Audio key, the model id in the binding (e.g. `s3-pro-free`) is sent as the
`model` header, and a base URL ending in `/v1` is accepted without doubling
the segment.

## 4. IPC

```
asterdesk/speech/getStatus → SpeechStatus (no secrets)
asterdesk/speech/transcribe
asterdesk/speech/synthesize
```

Errors: `SPEECH_NOT_CONFIGURED`, `SPEECH_PROTOCOL_UNSUPPORTED`,
`SPEECH_INPUT_TOO_LARGE`. Network/auth reuse `NETWORK_ERROR` /
`PROVIDER_UNAUTHORIZED`. A missing or disabled provider returns `NOT_FOUND`.

## 5. Plugin adapters

`pi.speech.registerAdapter({ protocol, label, roles, handle })` requires
`speech.adapter.register` (high risk). The handle stays in the plugin process.
The host stores metadata only and calls `speech.handle`. A handle may return
`{ kind: "text" }`, `{ kind: "audio", mimeType, data }`, or
`{ kind: "http", call }` for the host to execute with the bound key. HTTP URLs
must stay on the provider origin. Built-in protocol ids are reserved. Unload
unregisters.

## 6. Product

Settings → AI has one optional **Voice replies** card (ADR 0306) that writes
`settings.speech.synthesize` (provider, protocol, model id, optional voice id).
With a synthesis binding, Agent answer prose and personal-assistant reply
bubbles show voice bars instead of text. Right-click the bar to view/hide the
original Markdown or copy the reply. Without the binding, ordinary text is
shown and no voice bar exists. Tool/process rows and errors remain unchanged.
Streaming voice bars are disabled until the reply settles. Each split assistant
bubble owns its segment's clip while retaining the original message quote id.

Clicking a settled bar calls `speech/synthesize` and plays its bounded `dataUrl`
in-app. Playback shows a pause icon instead of the play triangle; clicking pauses,
and clicking again resumes the same audio at the retained position without
resynthesis. Switching clips stops the old clip. Removing/changing the binding,
unmounting the reply or changing sessions stops playback and invalidates pending
results. Replies are never auto-played. Duration is unknown until audio metadata
is available, rather than an estimated length presented as real duration.
Other speech bindings (`transcribe`, plugin adapters) stay without a Settings
surface (ADR 0291). Whisper / TTS models must not appear in the chat model
picker.

v1 does not implement microphone capture, Realtime, or agent tools.
