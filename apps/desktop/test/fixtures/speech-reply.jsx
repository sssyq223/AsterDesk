import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { StreamingAssistantMessage } from "../../src/features/chat/transcript/StreamingAssistantMessage";
import { VoiceMessageBubble } from "../../src/features/chat/transcript/VoiceMessageBubble";
import { SpeechReplyCard } from "../../src/features/settings/speech-reply-card";
import { TranscriptMenuProvider } from "../../src/features/chat/transcript/TranscriptMenu";
import { speechReplyController } from "../../src/lib/speech-reply";
import { clips, requests, saves, deferSynthesis, resolveSynthesis } from "./speech-reply-boundary";
const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } }, interpolation: { escapeValue: false } });
const root = createRoot(document.getElementById("root"));
const voice = { kind: "voice_message", version: 1, text: "A deterministic assistant voice reply.", path: "fixture.mp3", mimeType: "audio/mpeg" };
let props = { sessionId: "session-one", messageId: "reply-one", voice };
let mode = "voice";
function render(patch = {}) {
  props = { ...props, ...patch };
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><TranscriptMenuProvider>
    {mode === "settings" ? <SpeechReplyCard /> : mode === "text" ? <StreamingAssistantMessage isActive={false}
      message={{ id: "plain", role: "assistant", content: "Ordinary text remains text.", status: "complete" }} /> : <VoiceMessageBubble {...props} />}
  </TranscriptMenuProvider></I18nextProvider>));
}
window.speechFixture = {
  render,
  show(value) { mode = value; render(); },
  deferSynthesis, resolveSynthesis,
  unmount() { flushSync(() => root.render(null)); },
  snapshot: () => speechReplyController.getSnapshot(),
  requests: () => requests,
  saves: () => saves,
  clips: () => clips.map(({ currentTime, duration, paused, plays, src }) => ({ currentTime, duration, paused, plays, src })),
  seek(time) { clips.at(-1).currentTime = time; },
};
render();
