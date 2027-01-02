import React, { act } from "react";
import { createRoot } from "react-dom/client";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "../../../../packages/i18n/src/index.ts";
import { IPC } from "../../../../packages/shared/src/protocol.ts";
import { ChatTranscript } from "../../src/components/ChatTranscript.tsx";
import { useAppStore } from "../../src/stores/app-store.ts";
import { api } from "../../src/lib/api.ts";
import { syncAssistantSessionIds } from "../../src/lib/assistant-presentation.ts";
import { createReminderDeliveryHandler } from "../../src/lib/assistant-reminder-delivery.ts";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const listeners = new Map(), checks = [], calls = [], alerts = [];
const check = (pass, message) => checks.push({ pass: Boolean(pass), message });
window.piDesktop = {
  platform: "win32",
  on(channel, listener) { listeners.set(channel, listener); return () => listeners.delete(channel); },
  async invoke(channel) { calls.push(channel); throw Error("Unexpected fixture RPC: " + channel); },
};
const owner = { id: "owner", role: "user", content: "The desk still needs tidying.", status: "complete", createdAt: "2027-01-02T00:00:00+08:00" };
const message = { id: "assistant-wake:wake-live", role: "assistant", content: "How is the desk now?", status: "complete", createdAt: "2027-01-02T00:01:00+08:00" };
function Harness() {
  const sessionId = useAppStore(state => state.activeSessionId);
  const messages = useAppStore(state => state.messages);
  return <ChatTranscript sessionId={sessionId} messages={messages} isRunning={false} />;
}
window.fixtureDone = (async () => {
  await i18next.use(initReactI18next).init({ lng: "en", fallbackLng: "en", initImmediate: false,
    resources: Object.fromEntries(Object.entries(catalogs).map(([locale, catalog]) => [locale, { translation: catalog }])) });
  syncAssistantSessionIds({ primarySessionId: "assistant", sessions: [{ sessionId: "assistant" }] });
  useAppStore.setState({ activeSessionId: "assistant", messages: [owner], retainedTranscripts: { assistant: [owner] } });
  const off = api.onAssistantReminderDelivered(createReminderDeliveryHandler({
    publish: delivery => useAppStore.getState().receiveTranscriptDelivery(delivery), notify: text => alerts.push(text),
  }));
  const root = createRoot(document.getElementById("root"));
  await act(async () => root.render(<Harness />));
  const text = () => document.getElementById("root").textContent;
  const initialCalls = calls.length;
  const receive = () => listeners.get(IPC.event.assistantReminderDelivered)({ sessionId: "assistant", message, recovered: true });
  check(!text().includes(message.content), "idle reply starts absent from the actual transcript");
  await act(async () => { receive(); });
  check(text().includes(message.content), "Main delivery IPC immediately paints the real assistant transcript without reload");
  await act(async () => { receive(); });
  check(useAppStore.getState().messages.filter(row => row.id === message.id).length === 1, "repeated IPC keeps one durable message identity");
  check(text().split(message.content).length === 2, "duplicate delivery does not create a second visible reply");
  check(calls.length === initialCalls, "delivery makes no model, history or other RPC request");
  await act(async () => useAppStore.setState({ activeSessionId: "other", messages: [] }));
  await act(async () => { receive(); });
  check(!text().includes(message.content), "late delivery never leaks into a different open chat");
  await act(async () => useAppStore.setState({ activeSessionId: "assistant", messages: useAppStore.getState().retainedTranscripts.assistant }));
  check(text().includes(message.content), "returning to the assistant retains the delivered reply");
  check(alerts.length === 0, "idle chat never invokes the toast/chime boundary");
  off();
  check(!listeners.has(IPC.event.assistantReminderDelivered), "delivery subscription cleans up");
  await act(async () => root.unmount());
  return { checks, calls };
})().catch(error => ({ error: String(error.stack ?? error), checks, calls }));
