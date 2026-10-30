const TITLE_DATA = "data-ui-title";
const EXCLUDED = "head, iframe, webview, object, embed, .ui-tooltip";
const NAMED_CONTROL = "button, a[href], input, select, textarea, img, [role], [tabindex]";

export type NativeTitleTarget = {
  anchor: HTMLElement;
  label: string;
  mode: "pointer" | "focus";
};

/** Owns only the shell document; never enters frames, guests or shadow roots. */
export function installNativeTitleTooltips(
  onTarget: (target: NativeTitleTarget | null) => void,
) {
  const titles = new Map<HTMLElement, string>();
  const generatedNames = new WeakMap<HTMLElement, string>();
  const ownTitleWrites = new WeakMap<HTMLElement, number>();
  let observing = false;
  let active: NativeTitleTarget | null = null;
  let lastTarget: Element | null = null;
  let mode: NativeTitleTarget["mode"] = "pointer";

  const eligible = (node: Element): node is HTMLElement =>
    node instanceof HTMLElement && !node.closest(EXCLUDED);

  const releaseName = (node: HTMLElement) => {
    const generated = generatedNames.get(node);
    if (generated !== undefined && node.getAttribute("aria-label") === generated) {
      node.removeAttribute("aria-label");
    }
    generatedNames.delete(node);
  };

  const hasContentName = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) return Boolean(node.textContent?.trim());
    if (!(node instanceof Element)) return false;
    if (node.matches('[aria-hidden="true"], [hidden], script, style')) return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (node.getAttribute("aria-label") || node.getAttribute("aria-labelledby") || node.getAttribute("alt")) return true;
    return Array.from(node.childNodes).some(hasContentName);
  };
  const preserveName = (node: HTMLElement, title: string) => {
    releaseName(node);
    if (!title || !node.matches(NAMED_CONTROL)) return;
    if (node.matches('[aria-hidden="true"], [hidden], [role="none"], [role="presentation"]')) return;
    // Do not replace visible text, explicit ARIA, associated labels, image alt,
    // or a descendant's name with a (possibly more verbose) hover description.
    if (node.hasAttribute("aria-label") || node.hasAttribute("aria-labelledby")) return;
    if (node instanceof HTMLImageElement && node.hasAttribute("alt")) return;
    const field = node instanceof HTMLInputElement || node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement;
    if (field && node.labels?.length) return;
    if (node instanceof HTMLInputElement &&
      (["submit", "reset"].includes(node.type) || (node.type === "button" && node.value))) return;
    if (node instanceof HTMLInputElement && node.type === "image" && node.alt) return;
    // A select's options and a textarea's contents are values, not names.
    if (!field && Array.from(node.childNodes).some(hasContentName)) return;
    node.setAttribute("aria-label", title);
    generatedNames.set(node, title);
  };

  const adopt = (node: HTMLElement) => {
    const title = node.getAttribute("title");
    if (title === null) {
      titles.delete(node);
      node.removeAttribute(TITLE_DATA);
      releaseName(node);
      return;
    }
    titles.set(node, title);
    node.setAttribute(TITLE_DATA, title);
    preserveName(node, title);
    // Keep an empty sentinel rather than removing the attribute: React must
    // still emit a mutation when a later render removes or empties its title.
    // It also suppresses Chromium's inherited native tooltip.
    if (title !== "") {
      if (observing && node.isConnected) ownTitleWrites.set(node, (ownTitleWrites.get(node) ?? 0) + 1);
      node.setAttribute("title", "");
    }
  };

  const restore = (node: HTMLElement) => {
    const title = titles.get(node);
    if (title !== undefined && node.getAttribute("title") === "") {
      node.setAttribute("title", title);
    }
    titles.delete(node);
    node.removeAttribute(TITLE_DATA);
    releaseName(node);
  };

  const publish = (next: NativeTitleTarget | null) => {
    if (active?.anchor === next?.anchor && active?.label === next?.label &&
      active?.mode === next?.mode) return;
    active = next;
    onTarget(next);
  };

  const resolve = (target = lastTarget) => {
    if (!target?.isConnected || target.closest(EXCLUDED) ||
      target.closest("[data-ui-tooltip]")) return null;
    for (let node: Element | null = target; node; node = node.parentElement) {
      if (!eligible(node)) continue;
      const label = node.getAttribute(TITLE_DATA);
      // An explicitly empty title blocks inheritance from an ancestor.
      if (label !== null) return label ? { anchor: node, label, mode } : null;
    }
    return null;
  };

  const activate = (target: EventTarget | null, nextMode: NativeTitleTarget["mode"]) => {
    lastTarget = target instanceof Element ? target : null;
    mode = nextMode;
    publish(resolve());
  };
  const dismiss = () => {
    lastTarget = null;
    publish(null);
  };
  const pointer = (target: EventTarget | null) => {
    const element = target instanceof Element ? target : null;
    // Explicit shared tooltips keep ownership; unrelated mouse movement must
    // not dismiss a tooltip belonging to the keyboard-focused control.
    if (element?.closest("[data-ui-tooltip]") || resolve(element)) activate(target, "pointer");
    else if (resolve(document.activeElement)) activate(document.activeElement, "focus");
    else activate(target, "pointer");
  };
  const over = (event: PointerEvent) => {
    if (event.pointerType !== "touch") pointer(event.target);
  };
  const out = (event: PointerEvent) => pointer(event.relatedTarget);
  const focus = (event: FocusEvent) => activate(event.target, "focus");
  const blur = (event: FocusEvent) => activate(event.relatedTarget, "focus");
  const key = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
  const visibility = () => { if (document.hidden) dismiss(); };

  // Only initial startup scans the document. Later deliveries visit changed
  // attributes and added/removed subtrees, not the entire streaming transcript.
  const collect = (node: Node, selector: string, visit: (node: HTMLElement) => void) => {
    if (!(node instanceof Element) || node.closest(EXCLUDED)) return;
    if (node.matches(selector) && eligible(node)) visit(node);
    node.querySelectorAll(selector).forEach((child) => { if (eligible(child)) visit(child); });
  };
  collect(document.documentElement, "[title]", adopt);
  const observer = new MutationObserver((records) => {
    const changed = new Set<HTMLElement>();
    const removed: Node[] = [];
    const names = new Set<HTMLElement>();
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof HTMLElement) {
        const count = ownTitleWrites.get(record.target) ?? 0;
        if (count) ownTitleWrites.set(record.target, count - 1);
        else if (eligible(record.target)) changed.add(record.target);
      } else if (record.type === "childList") {
        record.addedNodes.forEach((node) => collect(node, "[title]", (child) => {
          if (!titles.has(child)) changed.add(child);
        }));
        removed.push(...record.removedNodes);
      }
      if (record.type === "childList" || record.type === "characterData") {
        for (let node = record.target instanceof Element ? record.target : record.target.parentElement;
          node; node = node.parentElement) {
          if (node instanceof HTMLElement && titles.has(node) && node.matches(NAMED_CONTROL)) names.add(node);
        }
      }
    }
    changed.forEach(adopt);
    for (const node of removed) {
      if (!node.isConnected) collect(node, `[${TITLE_DATA}]`, restore);
    }
    names.forEach((node) => {
      const title = titles.get(node);
      if (title !== undefined) preserveName(node, title);
    });
    publish(resolve());
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["title"],
  });
  observing = true;
  // Capture pointer events also reaches disabled native buttons without a wrapper.
  document.addEventListener("pointerover", over, true);
  document.addEventListener("pointerout", out, true);
  document.addEventListener("focusin", focus, true);
  document.addEventListener("focusout", blur, true);
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("click", dismiss, true);
  document.addEventListener("keydown", key, true);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("scroll", dismiss, true);
  window.addEventListener("blur", dismiss);

  return {
    dismiss,
    dispose() {
      observer.disconnect();
      observing = false;
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", blur, true);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("click", dismiss, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("blur", dismiss);
      titles.forEach((_title, node) => restore(node));
      dismiss();
    },
  };
}
