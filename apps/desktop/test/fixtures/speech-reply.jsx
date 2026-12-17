import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import "../../../../packages/chat-ui/src/typography.css";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/ui-kit.css";
import "../../src/styles/settings.css";
import { StreamingAssistantMessage } from "../../src/features/chat/transcript/StreamingAssistantMessage";
import { VoiceMessageBubble } from "../../src/features/chat/transcript/VoiceMessageBubble";
import { AssistantPersonaDialog } from "../../src/components/AssistantPersonaDialog";
import { TranscriptMenuProvider } from "../../src/features/chat/transcript/TranscriptMenu";
import { speechReplyController } from "../../src/lib/speech-reply";
window.addEventListener("error", event => console.error(event.error?.stack ?? event.message));
import { clips, requests, saves, deferSynthesis, resolveSynthesis, setMetadataDuration } from "./speech-reply-boundary";
const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } }, interpolation: { escapeValue: false } });
const root = createRoot(document.getElementById("root"));
const voice = { kind: "voice_message", version: 1, text: "A deterministic assistant voice reply.", path: "fixture.mp3", mimeType: "audio/mpeg" };
let props = { sessionId: "session-one", messageId: "reply-one", voice };
let mode = "voice";
function render(patch = {}) {
  props = { ...props, ...patch };
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><TranscriptMenuProvider>
    {mode === "settings" ? <AssistantPersonaDialog onClose={() => { mode = "text"; render(); }} /> : mode === "text" ? <StreamingAssistantMessage isActive={false}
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
  clips: () => clips.filter(clip => clip.plays > 0).map(({ currentTime, duration, paused, plays, src }) => ({ currentTime, duration, paused, plays, src })),
  metadataClips: () => clips.filter(clip => clip.preload === "metadata").map(({ src, plays, onloadedmetadata, ondurationchange, onerror }) => ({ src, plays, detached: !onloadedmetadata && !ondurationchange && !onerror })),
  setMetadataDuration,
  metadataEvent(duration, error = false) { const clip = clips.filter(clip => clip.preload === "metadata").at(-1); clip.duration = duration; if (error) clip.onerror?.(); else clip.onloadedmetadata?.(); },
  seek(time) { const clip = clips.filter(clip => clip.plays > 0).at(-1); clip.currentTime = time; clip.ontimeupdate?.(); },
  end() { clips.filter(clip => clip.plays > 0).at(-1).onended?.(); },
};
render();
