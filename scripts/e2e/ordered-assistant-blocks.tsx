import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import { applyMessageUpdate, captureAssistantParts, hostedSearchFromMessage, toWireMessageUpdate, type UiMessage } from "@asterdesk/shared";
import { AssistantTurn } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

function assert(value: unknown, label: string): asserts value {
  if (!value) throw new Error(`Ordered assistant blocks: ${label}`);
}

/** Real Chromium/React flow: cumulative stream, disclosure, unmount and JSON reopen. */
export async function orderedAssistantBlocksProbe() {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  const initialSettings = useAppStore.getState().settings;
  const container = document.createElement("div");
  container.className = "thread-content";
  document.body.append(container);
  const errors: unknown[] = [];
  const root = createRoot(container, { onUncaughtError: error => errors.push(error) });
  const intro = "ORDERED_INTRO 🧭";
  const middle = "ORDERED_MIDDLE";
  const final = "ORDERED_CONCLUSION";
  const content = [
    { type: "text", text: intro },
    { type: "hostedSearch", phase: "web_search_call", blockId: "one", status: "completed", wire: { action: { type: "search", query: "first" } } },
    { type: "text", text: middle },
    { type: "hostedSearch", phase: "web_search_call", blockId: "two", status: "completed", wire: { action: { type: "search", query: "second" } } },
    { type: "text", text: final },
  ];
  const user: UiMessage = { id: "ordered-user", role: "user", content: "Research", createdAt: "2027-01-01T00:00:00Z" };
  let live: UiMessage = { id: "ordered", role: "assistant", content: "", createdAt: user.createdAt, status: "streaming" };
  const render = (message: UiMessage, active: boolean) => {
    const entry = buildTranscriptEntries([user, message]).entries.find(item => item.kind === "assistant-turn");
    assert(entry?.kind === "assistant-turn", "turn exists");
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><AssistantTurn entry={entry} isActive={active} /></I18nextProvider>));
    assert(errors.length === 0, errors.map(String).join("; "));
  };
  const paragraphs = () => [...container.querySelectorAll<HTMLElement>('[data-message-id="ordered"][data-message-part-start]')];
  const assertOrder = (expected: string[], searches: number, visible = true) => {
    const rows = paragraphs();
    assert(rows.length === expected.length, "one DOM paragraph per source text block");
    rows.forEach((row, index) => {
      assert(row.textContent?.includes(expected[index]), `paragraph ${index} stays in order`);
      if (visible) assert(!row.closest('[hidden], [inert], [aria-hidden="true"]'), `paragraph ${index} stays visible`);
    });
    const groups = [...container.querySelectorAll<HTMLElement>(".tool-activity-group")]
      .filter(group => !group.closest('[hidden], [inert], [aria-hidden="true"]'));
    assert(groups.length === searches, `search group count ${groups.length}/${searches} (${live.status})`);
    groups.forEach((group, index) => {
      assert(!!(rows[index].compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING), "text precedes its search");
      if (rows[index + 1]) assert(!!(group.compareDocumentPosition(rows[index + 1]) & Node.DOCUMENT_POSITION_FOLLOWING), "search precedes next paragraph");
    });
  };
  const assertFolded = () => {
    const visibleParagraphs = paragraphs().filter(row => !row.closest('[hidden], [inert], [aria-hidden="true"]'));
    assert(visibleParagraphs.length === 1 && visibleParagraphs[0].textContent?.includes(final), "collapsed completion shows only the conclusion");
    for (const token of [intro, middle]) {
      const matches = [...container.querySelectorAll<HTMLElement>('[data-message-id="ordered"]')].filter(row => row.textContent?.includes(token));
      assert(matches.length > 0 && matches.every(row => !!row.closest('[hidden], [inert], [aria-hidden="true"]')), "intermediate prose folds with the tools");
    }
    assert([...container.querySelectorAll<HTMLElement>(".tool-activity-group")].every(group => !!group.closest('[hidden], [inert], [aria-hidden="true"]')), "collapsed tools stay hidden");
  };
  try {
    useAppStore.setState({ settings: { ...initialSettings, thinkingDisplayMode: "detailed", showThinking: false } });
    for (const count of [1, 2, 4, 5]) {
      const blocks = content.slice(0, count);
      const text = blocks.filter(block => block.type === "text").map(block => block.text).join("");
      const next: UiMessage = { ...live, content: text, assistantParts: captureAssistantParts(blocks), hostedSearch: hostedSearchFromMessage({ content: blocks }) };
      const event = toWireMessageUpdate({ type: "message_update", message: next, deltaText: text.slice(live.content.length) });
      live = applyMessageUpdate(live, JSON.parse(JSON.stringify(event)));
      render(live, true);
      assertOrder(count < 4 ? [intro] : count < 5 ? [intro, middle] : [intro, middle, final], count < 2 ? 0 : count < 4 ? 1 : 2);
    }
    live = { ...live, status: "complete" };
    render(live, false);
    const toggle = container.querySelector<HTMLButtonElement>(".turn-process > button");
    assert(toggle, "completed process has disclosure");
    if (toggle.getAttribute("aria-expanded") === "true") flushSync(() => toggle.click());
    assert(toggle.getAttribute("aria-expanded") === "false", "completed process folds");
    assertFolded();
    flushSync(() => toggle.click());
    assert(toggle.getAttribute("aria-expanded") === "true", "real disclosure expands");
    assertOrder([intro, middle, final], 2);
    flushSync(() => toggle.click());
    assertFolded();
    flushSync(() => root.render(null));
    render(JSON.parse(JSON.stringify(live)), false);
    assertFolded();
    assert(container.querySelectorAll(".message-meta-actions").length === 1, "source actions occur once after reopen");
    const reopenedToggle = container.querySelector<HTMLButtonElement>(".turn-process > button");
    assert(reopenedToggle, "reopened process has disclosure");
    flushSync(() => reopenedToggle.click());
    assertOrder([intro, middle, final], 2);
    flushSync(() => reopenedToggle.click());
    assertFolded();
    return { ok: true, streamSnapshots: 4, paragraphOrder: true, completedDisclosure: true, collapsedConclusionOnly: true, jsonReopen: true };
  } finally {
    flushSync(() => root.unmount());
    container.remove();
    useAppStore.setState({ settings: initialSettings });
  }
}
