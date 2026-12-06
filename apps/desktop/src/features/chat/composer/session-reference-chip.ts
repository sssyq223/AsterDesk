import { sessionLinkSpans } from "@asterdesk/shared";

/** Keep the canonical Markdown in the draft; only its DOM projection is compact. */
export function appendSessionReferenceNodes(
  parent: HTMLElement,
  text: string,
  removeLabelFor: (title: string) => string,
  onRemove: (source: string, index?: number) => void,
): void {
  let offset = 0;
  for (const link of sessionLinkSpans(text)) {
    parent.append(document.createTextNode(text.slice(offset, link.start)));
    const source = text.slice(link.start, link.end);
    const chip = document.createElement("span");
    chip.className = "composer-chip composer-session-reference";
    chip.contentEditable = "false";
    chip.dataset.sessionLink = source;
    chip.title = link.title;
    chip.setAttribute("role", "listitem");
    chip.setAttribute("aria-label", link.title);
    const icon = document.createElement("span");
    icon.className = "composer-chip-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z"/></svg>';
    const name = document.createElement("span");
    name.className = "composer-chip-name";
    name.textContent = link.title;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "composer-chip-remove";
    remove.title = removeLabelFor(link.title);
    remove.setAttribute("aria-label", remove.title);
    remove.textContent = "×";
    remove.addEventListener("mousedown", (event) => event.preventDefault());
    remove.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    });
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      let index = 0;
      for (const node of Array.from(parent.childNodes)) {
        if (node === chip) break;
        const element = node instanceof HTMLElement ? node : null;
        index += element?.dataset.sessionLink?.length ?? (element?.dataset.token ? 1 : (node.textContent ?? "").length);
      }
      onRemove(source, index);
    });
    chip.append(icon, name, remove);
    parent.append(chip);
    offset = link.end;
  }
  parent.append(document.createTextNode(text.slice(offset)));
}
