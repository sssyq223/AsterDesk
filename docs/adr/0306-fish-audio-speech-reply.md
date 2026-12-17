# ADR 0306: Built-in Fish Audio speech protocol and assistant voice replies

- Status: Accepted for implementation
- Date: 2026-12-17
- Deciders: AsterDesk core
- Amends: [ADR 0291](0291-remove-speech-settings-ui.md) (one optional Settings
  entry), [ADR 0281](0281-host-speech-capability.md) (adds a built-in protocol)
- Related: [03-runtime/20-speech.md](../spec/03-runtime/20-speech.md) ·
  [04-ux/06-settings-ia.md](../spec/04-ux/06-settings-ia.md)

## Context

Users with a Fish Audio API key want the assistant's reply itself spoken: the
reply shows a play control, clicking it synthesizes that reply through the
host speech capability and plays the clip in the desktop app (like a chat
app's voice message) — not a realtime voice call and not a plugin. ADR 0291
removed every speech settings surface, and the built-in protocols only cover
OpenAI Audio and Chat Completions audio, so a Fish Audio key had nowhere to go
and a reply had no playback control. The host already returns a bounded
`dataUrl` (<= 8 MiB) on `speech/synthesize`, while ADR 0281/0291 assumed no
renderer consumer existed.

## Decision

1. Add the built-in `fish_audio` speech protocol (synthesize only, no
   transcription): `POST {baseUrl}/v1/tts` with the provider key as Bearer, the
   binding's `modelId` as the `model` header, and a JSON body carrying `text`,
   `format` (default `mp3`) and the optional voice as `reference_id`. A base
   URL already ending in `/v1` does not double the segment. No new IPC channel
   and no new settings field: the binding is the existing
   `settings.speech.synthesize`.
2. Settings → AI regains one optional **Voice replies** card that writes
   `settings.speech.synthesize` (custom provider, protocol, model id, optional
   voice id). Transcription bindings and search indexing stay as ADR 0291 left
   them.
3. A synthesis binding selects voice-first Agent answers and personal-assistant
   bubbles: a play/waveform/duration bar replaces prose, with reversible text
   disclosure and copy in its context menu. Without a binding, text is shown
   without a bar. Clicking a settled bar calls the existing `speech/synthesize`
   IPC and plays the returned `dataUrl` in the renderer. Clicking during playback
   pauses; the next click resumes the same audio and position without synthesis.
   Only one clip is active, stale results are discarded, and removing/changing
   configuration or leaving the reply stops playback. Replies never auto-play.
   Process/error content keeps its existing presentation.
4. The renderer consumes the TTS `dataUrl` only for that playback path; no
   provider secret and no raw audio file path cross the boundary.

## Consequences

- A Fish Audio key works through a custom API-key provider with no plugin
  install; other speech protocols can use the same card.
- `dataUrl` becomes an intentional renderer payload (previously unused), so
  the "audio bytes never enter the renderer" wording in ADR 0281/0291 is
  superseded for TTS playback only.
- The chat model picker still excludes speech models; bindings remain optional
  and absent by default.
