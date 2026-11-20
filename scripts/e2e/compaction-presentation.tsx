import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import { contextCompactionMark, type UiMessage } from "@asterdesk/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const createdAt = "2026-11-20T00:00:00Z";
const message = (id: string, role: UiMessage["role"], content: string, extra = {}): UiMessage =>
  ({ id, role, content, createdAt, ...extra });

/** Real event store, transcript React tree, scroll hook and browser layout; no model or profile. */
export async function compactionPresentationProbe() {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const results = [];
  for (const width of [1100, 420]) {
    const sessionId = `compaction-presentation-${width}`;
    const host = document.createElement("div");
    host.style.cssText = `width:${width}px;height:750px;position:relative;display:flex;flex-direction:column`;
    document.body.append(host);
    const root = createRoot(host);
    let messages = [message("user", "user", "Review the project")];
    for (let i = 0; i < 12; i++) {
      messages.push(message(`a${i}`, "assistant", "", { toolCalls: [{ id: `call${i}`, name: "Read", arguments: { path: `file${i}.ts` } }] }),
        message(`t${i}`, "tool", "File contents", { toolCallId: `call${i}`, toolName: "Read" }));
    }
    const progress = { version: 1 as const, id: "slot", throughMessageId: "t11", phase: "running" as const, attempt: 1 };
    const emit = (event: any) => flushSync(() => useAppStore.getState().handleAgentEvent({ sessionId, event }));
    const paint = () => flushSync(() => root.render(<I18nextProvider i18n={i18n}>
      <ChatTranscript sessionId={sessionId} messages={messages} isRunning={false} hasMoreBefore={false} />
    </I18nextProvider>));
    try {
      paint();
      emit({ type: "compaction_start", reason: "threshold", background: true, progress });
      await frame(); await frame();
      const row = host.querySelector<HTMLElement>('[data-compaction-id="slot"]');
      assert(row, "start must immediately render a placeholder even with folded process");
      const height = row.getBoundingClientRect().height;
      assert(height > 10, "placeholder must reserve visible height");
      messages = [...messages, message("tail", "assistant", "The answer continues after the original compaction position. ".repeat(30))];
      paint(); await frame(); await frame();
      const tail = host.querySelector<HTMLElement>('[data-message-id="tail"]');
      assert(tail, "new output missing");
      const before = tail.getBoundingClientRect().top - row.getBoundingClientRect().top;
      const transitions = [
        { type: "compaction_end", reason: "threshold", ok: false, willRetry: true, progress: { ...progress, phase: "failed" } },
        { type: "compaction_start", reason: "threshold", background: true, progress: { ...progress, attempt: 2 } },
        { type: "compaction_end", reason: "threshold", ok: true, mark: contextCompactionMark({ id: "checkpoint", summary: "Summary", tokensBefore: 1000, createdAt, throughMessageId: "tail", firstKeptMessageId: "tail", details: { presentation: progress } }) },
        // Delayed status must not resurrect a completed row.
        { type: "compaction_start", reason: "threshold", background: true, progress },
      ];
      for (const event of transitions) {
        emit(event); await frame(); await frame();
        assert(host.querySelector('[data-compaction-id="slot"]') === row, "transition remounted the row");
        assert(host.querySelectorAll('[data-compaction-id="slot"]').length === 1, "transition duplicated row");
        assert(Math.abs(row.getBoundingClientRect().height - height) < 1, "transition changed row height");
        assert(Math.abs(tail.getBoundingClientRect().top - row.getBoundingClientRect().top - before) < 1, "transition moved the anchor relative to following text");
      }
      assert(row.textContent?.includes("compacted"), `stale progress replaced completion: ${row.textContent}`);
      flushSync(() => root.render(null));
      paint(); await frame(); await frame();
      const reopened = host.querySelector<HTMLElement>('[data-compaction-id="slot"]');
      const reopenedTail = host.querySelector<HTMLElement>('[data-message-id="tail"]');
      assert(reopened && reopenedTail, "reopened history lost the fixed row");
      assert(Math.abs(reopenedTail.getBoundingClientRect().top - reopened.getBoundingClientRect().top - before) < 1,
        "reopening moved the completed row to the newer coverage boundary");
      results.push({ width, height, transitions: transitions.length, stable: true, reopened: true });
    } finally { flushSync(() => root.unmount()); host.remove(); }
  }
  return results;
}

(globalThis as any).compactionPresentationProbe = compactionPresentationProbe;
