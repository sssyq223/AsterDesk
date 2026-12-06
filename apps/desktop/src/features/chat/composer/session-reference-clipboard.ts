import { formatSessionLink, sessionLinkSpans } from "@asterdesk/shared";
import { editorSelectionRange, readEditorValue } from "./editor";
import type { ComposerDraftController } from "./hooks/useComposerDraft";

export function pasteSessionReferences(
  editor: HTMLElement,
  text: string,
  draft: Pick<ComposerDraftController, "fileReferencesRef" | "applyEditorDraft">,
): boolean {
  const links = sessionLinkSpans(text);
  if (!links.length) return false;
  let inserted = text;
  for (const link of [...links].reverse()) {
    inserted = inserted.slice(0, link.start) + formatSessionLink(link.sessionId, link.title) + inserted.slice(link.end);
  }
  const source = readEditorValue(editor);
  const { start, end } = editorSelectionRange(editor);
  draft.applyEditorDraft(source.slice(0, start) + inserted + source.slice(end), draft.fileReferencesRef.current, start + inserted.length);
  return true;
}

/** Browser selection text would otherwise copy only the visible title. */
export function copySessionReferenceSelection(
  editor: HTMLElement,
  clipboard: DataTransfer,
  cut: boolean,
  onInput: (source: string, caret: number) => void,
): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return false;
  const fragment = range.cloneContents();
  if (!fragment.querySelector("[data-session-link]")) return false;
  const container = document.createElement("div");
  container.append(fragment);
  // Preserve file chips in mixed selections as ordinary file references too.
  for (const chip of container.querySelectorAll<HTMLElement>(".composer-chip:not([data-session-link])")) {
    chip.replaceWith(document.createTextNode(`@${JSON.stringify(chip.title)}`));
  }
  clipboard.setData("text/plain", readEditorValue(container));
  if (cut) {
    range.deleteContents();
    onInput(readEditorValue(editor), editorSelectionRange(editor).start);
  }
  return true;
}
