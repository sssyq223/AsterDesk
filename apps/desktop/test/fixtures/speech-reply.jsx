import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { StreamingAssistantMessage } from "../../src/features/chat/transcript/StreamingAssistantMessage";
import { TranscriptMenuProvider } from "../../src/features/chat/transcript/TranscriptMenu";
import { speechReplyController } from "../../src/lib/speech-reply";
import { useAppStore, binding, clips, requests, deferSynthesis, resolveSynthesis } from "./speech-reply-boundary";

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } }, interpolation: { escapeValue: false } });
const root = createRoot(document.getElementById("root"));
let props = { sessionId: "session-one", voiceReply: true, isActive: false,
  message: { id: "reply-one", role: "assistant", content: "A deterministic assistant voice reply.", status: "complete" } };
function render(patch = {}) {
  props = { ...props, ...patch };
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><TranscriptMenuProvider>
    <StreamingAssistantMessage {...props} />
  </TranscriptMenuProvider></I18nextProvider>));
}
window.speechFixture = {
  render,
  configure(enabled) {
    flushSync(() => useAppStore.setState({ settings: { speech: { synthesize: enabled ? binding : undefined }, theme: "light" } }));
  },
  deferSynthesis, resolveSynthesis,
  unmount() { flushSync(() => root.render(null)); },
  snapshot: () => speechReplyController.getSnapshot(),
  requests: () => requests,
  clips: () => clips.map(({ currentTime, duration, paused, plays, src }) => ({ currentTime, duration, paused, plays, src })),
  seek(time) { clips.at(-1).currentTime = time; },
};
render();
