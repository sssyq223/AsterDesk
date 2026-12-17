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
unconfigured state. Plugins and IPC consumers retain this capability; personal
assistant voice messages use the independent Audio configuration (ADR 0306).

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

Personal assistant settings → **Voice** independently configures endpoint, API
key, built-in protocol, model id and optional voice id. The global Audio destination
and its settings-search entries are removed. The main panel contains a service
summary, enable switch and current voice. A compact service dialog stages connection
edits until Save; a separate large voice-library dialog owns discovery and favorites.
Configuration and favorites are shared across assistant sessions. Optional `enabled`
defaults to true for legacy records. False rejects new dedicated synthesis before
provider lookup, network or scratch writes, without deleting credentials, favorites
or historical audio. Up to 32 named voice presets (unique ids, names up to 80 characters,
ids up to 64 characters) are saved in the same encrypted record. `voice` is the
default id and must belong to `voices` when a list is supplied; an empty default
uses provider behavior. Legacy single `voice` configurations remain readable and
are presented as one preset on edit. Deleting the default clears the selection.
Both runtime and reverse-RPC host policy allow `send_voice` only for the trusted
assistant identity. Ordinary sessions cannot bypass this through `tools.execute`.
The voice-library dialog provides a Fish public catalog, favorites, public-sample
preview and default selection, with independent scrolling and a persistent footer.
Closing it stops preview, restores opener focus and does not close assistant settings.
Catalog requests use a fixed endpoint, bounded query/page input and a 15-second
timeout. Sample URLs require HTTPS and an exact allowlisted Fish storage host/path,
including official signed R2 URLs resolved on demand rather than persisted. No API key
is sent to discovery. Favorites import accepts a bounded JSON array of id/name
(or legacy _id/title) records, merges by id and rejects invalid or oversized input.
Voice message pills use the assistant bubble surface and text theme tokens without an outer bubble.
The record is saved through the host's encrypted secret mechanism, separately
from `AppSettings.speech`. Public reads return only configuration plus `hasKey`.
Blank keys retain the previous credential; a changed endpoint requires a new key
when one was saved. Clearing configuration removes the credential from the record.
HTTPS is required except on loopback. Configuration updates are serialized.

Only the trusted personal-assistant coordinator receives `send_voice({ text })`.
The runtime catalog and main handler enforce assistant identity independently.
Text is required, nonblank and limited to 16,000 characters; no other arguments
are accepted. The assistant may choose to speak autonomously and may also send
ordinary text. Missing configuration and synthesis failures are tool errors.
Ordinary replies remain text and never gain global speech-conversion controls.

Synthesis produces a session-scratch audio file capped at 25,000,000 bytes.
Successful tool details contain a versioned `VoiceMessageResult` with
`kind: "voice_message"`, `version: 1`, `path`, allowlisted `mimeType`, and `text`.
Persistence retains the payload in `toolResult.structuredResult`; readers also
accept runtime `toolResult.details`. A successful typed receipt projects as a
voice bubble even with no accompanying text. No audio bytes or credentials are
stored in the transcript. Failed/malformed results never render playable audio.

`asterdesk/audio/configGet` and `asterdesk/audio/configSet` manage configuration.
`asterdesk/audio/readVoiceMessage` accepts only session/message identities and
returns an `app-file://voice/<sessionId>/<messageId>` URL. Playback rereads the
canonical successful receipt and validates realpath containment within that
session's scratch, generated file name, MIME and size before returning bytes.
GET/HEAD and bounded byte ranges support seeking. Foreign sessions, arbitrary
paths, outside symlinks, missing files and oversized audio are rejected.

Clicking plays the saved file without resynthesis. One clip is active; pause and
resume retain position. Switching clips, sessions or unmounting stops playback
and invalidates pending loads. Local media metadata is read without playback to
show total duration; unavailable metadata keeps a placeholder and does not block
playback. While playing, media progress events drive a remaining-time countdown;
pause freezes it, resume continues it, and completion restores total duration.
Metadata readers detach their handlers and source on completion or unmount; stale
results cannot update another message. Clips never auto-play. Right-click offers
show/hide spoken text and copy. Configuration
changes affect future sends; saved audio stays playable across reload and after
configuration removal. Other plugin speech bindings retain their API contracts.

This feature adds no microphone capture or Realtime surface.
