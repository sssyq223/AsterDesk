# ADR 0306: Dedicated Audio settings and assistant-chosen voice messages

- Status: Accepted
- Date: 2026-12-17
- Deciders: AsterDesk core
- Amends: [ADR 0291](0291-remove-speech-settings-ui.md),
  [ADR 0281](0281-host-speech-capability.md)
- Related: [Speech](../spec/03-runtime/20-speech.md),
  [Settings IA](../spec/04-ux/06-settings-ia.md)

## Context

Personal-assistant conversations need voice messages that the assistant can
choose to send, optionally accompanied by ordinary text. Configuring a speech
endpoint must not require adding a chat provider or exposing speech models in
the chat model picker. Converting every reply when the user presses play loses
the original clip on reload and makes all conversations depend on speech settings.

## Decision

1. Personal assistant settings has a **Voice** tab; no global Audio destination
   remains because only the assistant consumes this configuration. Its main panel
   contains the service summary, enable switch and current voice. A compact service
   dialog edits endpoint, key, protocol and model; a large library dialog manages
   discovery, favorites and defaults. Configuration is shared across assistant
   sessions. Built-in protocols remain `fish_audio`, `openai_audio` and
   `openai_chat_audio`, independent of chat providers. Configuration is absent by
   default. Optional `enabled` defaults to true for existing records; false blocks
   new dedicated synthesis without deleting credentials, favorites or saved audio.
2. Electron main stores the configuration as one atomic versioned record through
   the existing Rust host `secrets.set` / `secrets.getForRuntime` mechanism.
   The credential is never written to AppSettings, localStorage or a transcript.
   Reading configuration returns only public fields and `hasKey`. A blank key
   retains the saved key; changing endpoint requires a new key when a key exists.
   Clearing writes a disabled record without retaining the old credential.
3. `send_voice({ text })` is a built-in tool exposed only to the trusted personal
   assistant coordinator. Runtime catalog policy and the main-process handler
   both enforce this boundary. Tool arguments cannot select a session, endpoint,
   key, model or voice. The tool description allows autonomous conversational
   use and instructs the assistant to report failure honestly in text.
4. Synthesis runs when the assistant invokes the tool. Successful audio is saved
   in the calling session's durable scratch directory. The successful tool result
   carries `{ kind: "voice_message", version: 1, path, mimeType, text }` in its
   runtime `details`; persistence retains the typed payload as `structuredResult`.
   Readers accept either envelope. No inline audio or secret is persisted.
5. The personal-assistant transcript projects a successful typed tool result as
   a voice bubble in chronological order. Voice-only messages are supported;
   accompanying ordinary assistant prose stays text. Right-click offers text
   disclosure and copy. Ordinary Agent replies have no global conversion control.
6. Playback resolves a session/message identity through allowlisted IPC and
   `app-file://voice/<sessionId>/<messageId>`. Main rereads the canonical tool
   receipt, resolves real paths, enforces session scratch containment, file name,
   MIME and size limits, and serves bounded audio with range support. URLs never
   grant arbitrary filesystem reads. Reloading recreates the URL from persisted
   identity and does not invoke synthesis again.
7. One clip plays at a time. Pause/resume retains position, duration comes from
   media metadata, and session changes/unmount cancel pending loads and stop
   playback. Clips never auto-play. Changing or clearing Audio configuration
   affects future sends; historical voice messages remain playable.
8. The Fish Audio adapter sends `POST {endpoint}/v1/tts`, a Bearer key, a `model`
   header, and JSON `text`, `format` (default `mp3`) and optional `reference_id`
   from the configured voice. An endpoint ending in `/v1` does not double it.
   Existing plugin speech bindings and IPC synthesis retain their contracts.

## Consequences

The host remains the credential owner and Electron main remains the speech
orchestrator. No database migration or chat provider entry is required. Missing,
invalid, failed or deleted audio is reported as unavailable and never triggers
an automatic paid request. Session deletion may remove its owned audio with the
rest of its scratch data. This decision replaces the earlier per-reply global
conversion UI proposal; it adds no microphone capture or realtime call surface.
