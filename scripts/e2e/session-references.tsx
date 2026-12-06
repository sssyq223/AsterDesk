import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { I18nextProvider } from "react-i18next";
import type { i18n } from "i18next";
import { formatSessionLink, parseSessionLink, sessionLinkSpans } from "@asterdesk/shared";
import { Composer } from "../../apps/desktop/src/components/Composer";
import { SidebarSessionLinks } from "../../apps/desktop/src/features/sessions/SidebarSessionLinks";
import { SessionReferenceText } from "../../apps/desktop/src/features/sessions/SessionReferenceText";
import { Markdown } from "../../apps/desktop/src/components/Markdown";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { readEditorValue, setEditorCaret, editorSelectionRange } from "../../apps/desktop/src/features/chat/composer/editor";
import { readComposerDraft, deleteComposerDraft } from "../../apps/desktop/src/lib/composer-draft-cache";

const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
const painted = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Real menu, editor, draft, submit and transcript projections; no model calls. */
export async function verifySessionReferences(i18n: i18n) {
  const previous = useAppStore.getState();
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let clipboard = "";
  // Isolate the test from the user's system clipboard.
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (text: string) => { clipboard = text; },
  } });
  const source = { id: "reference-source", title: "交接 / title [A]", messageCount: 1,
    mode: "agent" as const, createdAt: "2026-01-01Z", updatedAt: "2026-01-01Z" };
  const destination = { ...source, id: "reference-target", title: "Destination", providerId: "reference-fixture", modelId: "test-model" };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const sent: string[] = [];
  let accept = false;
  const render = () => flushSync(() => root.render(<I18nextProvider i18n={i18n}>
    <div role="menu"><SidebarSessionLinks session={source} developerMode={false}
      closeMenus={() => {}} reportError={(error) => { throw error; }} /></div>
    <Composer />
    <div data-user-reference><SessionReferenceText text={sent.at(-1) ?? ""} renderText={(text) => text} /></div>
    <div data-assistant-reference><Markdown source={sent.at(-1) ?? ""} /></div>
  </I18nextProvider>));
  const editor = () => host.querySelector<HTMLElement>(".composer-input")!;
  const send = () => host.querySelector<HTMLButtonElement>(".send-btn")!;
  const paste = async (text: string) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
    flushSync(() => editor().dispatchEvent(event));
    await painted();
    assert(event.defaultPrevented, `paste was not handled; editable=${editor().contentEditable}`);
  };
  try {
    useAppStore.setState({ activeSessionId: destination.id, workspace: null, isRunning: false,
      sessions: [source, destination], composerPrefill: null,
      providers: [{ id: "reference-fixture", name: "Fixture", enabled: true, authKind: "none", hasSecret: false,
        vendorKey: "fixture", type: "custom", protocol: "openai-compatible", createdAt: source.createdAt, updatedAt: source.updatedAt,
        baseUrl: "https://fixture.invalid/v1", defaultModelId: "test-model", models: [],
        supportsReasoning: false, supportedThinkingLevels: ["off"] }],
      sendPrompt: async (text) => { sent.push(text); return accept; } });
    render();
    await painted();
    const copy = host.querySelector<HTMLButtonElement>('[data-action="copy-session-link"]')!;
    assert(copy && host.querySelector('[data-action="copy-conversation-id"]'), "ordinary session actions missing");
    assert(!host.querySelector('[data-action="open-session-path"]'), "scratch action leaked out of developer mode");
    copy.click();
    await painted();
    const link = clipboard;
    assert(sessionLinkSpans(link)[0]?.sessionId === source.id, "menu copied the wrong session");
    editor().focus();
    await paste(`Continue ${link} please`);
    assert(editor().querySelector(".composer-session-reference .composer-chip-name")?.textContent === source.title,
      `paste must display the exact title including slashes and brackets: ${editor().innerHTML}; source=${readEditorValue(editor())}`);
    assert(!editor().textContent?.includes(source.id), "composer leaked the long ID");
    assert(readEditorValue(editor()) === `Continue ${link} please`, "draft lost the canonical reference");
    const after = `Continue ${link}`.length;
    setEditorCaret(editor(), after);
    assert(editorSelectionRange(editor()).start === after, "caret after title chip uses canonical source offsets");
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(editor());
    selection.removeAllRanges(); selection.addRange(range);
    const copied = new DataTransfer();
    editor().dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: copied }));
    assert(copied.getData("text/plain") === `Continue ${link} please`, "copy lost the reference behind the title");
    send().click();
    await painted();
    assert(sent.at(-1) === `Continue ${link} please` && editor().querySelector(".composer-session-reference"),
      "rejected send must restore the title reference");
    // Drafts persist the canonical text, so switching or remounting needs no new storage shape.
    const saved = readComposerDraft(destination.id);
    assert(saved?.text.includes(link), "draft snapshot lost its link");
    flushSync(() => useAppStore.setState({ activeSessionId: source.id }));
    await painted();
    assert(!editor().querySelector(".composer-session-reference"), "reference leaked into another draft");
    flushSync(() => useAppStore.setState({ activeSessionId: destination.id }));
    await painted();
    assert(editor().querySelector(".composer-session-reference"), "switching back lost the title reference");
    accept = true;
    send().click();
    await painted();
    render();
    await painted();
    assert(!editor().querySelector(".composer-session-reference") && send().disabled, "accepted send did not clear the draft");
    for (const kind of ["user", "assistant"]) {
      const anchor = host.querySelector<HTMLAnchorElement>(`[data-${kind}-reference] .chat-session-reference`);
      assert(anchor?.textContent === source.title, `${kind} transcript must retain the title link: ${host.querySelector(`[data-${kind}-reference]`)?.innerHTML}`);
      assert(parseSessionLink(anchor!.getAttribute("href")!)?.sessionId === source.id, "transcript target changed");
    }
    const selected: { id: string; requireExisting?: boolean }[] = [];
    const selectSession = useAppStore.getState().selectSession;
    useAppStore.setState({ selectSession: async (id, options) => { selected.push({ id, requireExisting: options?.requireExisting }); } });
    host.querySelector<HTMLAnchorElement>("[data-user-reference] .chat-session-reference")!.click();
    await painted();
    assert(selected.length === 1 && selected[0].id === source.id && selected[0].requireExisting === true,
      "click must open the exact session through existence-checked navigation");
    useAppStore.setState({ selectSession });
    editor().focus();
    await paste(`${link} middle ${link}`);
    const remove = host.querySelectorAll<HTMLButtonElement>(".composer-session-reference .composer-chip-remove");
    flushSync(() => remove[1].click());
    assert(readEditorValue(editor()) === `${link} middle `, "removing a repeated reference removed the wrong occurrence");
    editor().focus();
    const cutRange = document.createRange(); cutRange.selectNodeContents(editor());
    selection.removeAllRanges(); selection.addRange(cutRange);
    const cut = new DataTransfer();
    editor().dispatchEvent(new ClipboardEvent("cut", { bubbles: true, cancelable: true, clipboardData: cut }));
    await painted();
    assert(readEditorValue(editor()) === "" && cut.getData("text/plain").includes(link), "cut must preserve the link and clear selection");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    deleteComposerDraft(destination.id); deleteComposerDraft(source.id);
    useAppStore.setState(previous, true);
    if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
}
