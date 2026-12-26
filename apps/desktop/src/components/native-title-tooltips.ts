const TITLE_DATA = "data-ui-title";
const EXCLUDED = "head, iframe, webview, object, embed, .ui-tooltip";
const NAMED_CONTROL = "button, a[href], input, select, textarea, img, [role], [tabindex]";
const INACCESSIBLE = '[aria-hidden="true"], [hidden], [inert]';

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
  // Hidden panes already hide their accessible subtree. Keep valid names
  // across a visibility swap; only changed content needs work on reveal.
  const deferredNames = new Set<HTMLElement>();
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

  const writeAttribute = (node: HTMLElement, name: string, value: string | null) => {
    if (node.getAttribute(name) === value) return;
    if (value === null) node.removeAttribute(name);
    else node.setAttribute(name, value);
  };

  const applyName = (node: HTMLElement, name: string | null) => {
    if (name === null) releaseName(node);
    else {
      writeAttribute(node, "aria-label", name);
      generatedNames.set(node, name);
    }
  };

  const hasContentName = (node: Node, labels: Map<Element, string | null>): boolean => {
    if (node.nodeType === Node.TEXT_NODE) return Boolean(node.textContent?.trim());
    if (!(node instanceof Element)) return false;
    if (node.matches('[aria-hidden="true"], [hidden], script, style')) return false;
    const label = labels.has(node) ? labels.get(node) : node.getAttribute("aria-label");
    // Nameless icons/empty wrappers cannot contribute a name at any visibility.
    // Check styles only along candidate-name paths, retaining every ancestor's
    // visibility gate (including hidden ancestors of explicitly visible children).
    if (!label && !node.getAttribute("aria-labelledby") && !node.getAttribute("alt") &&
      !Array.from(node.childNodes).some((child) => hasContentName(child, labels))) return false;
    const style = getComputedStyle(node);
    return style.display !== "none" && style.visibility !== "hidden";
  };
  const computeName = (node: HTMLElement, title: string | null, labels: Map<Element, string | null>): string | null => {
    if (!title || !node.matches(NAMED_CONTROL)) return null;
    // Computing descendant styles inside a retained, content-visibility:hidden
    // pane forces Chromium to render that skipped subtree. It has no accessible
    // controls until revealed; the visibility mutation below refreshes names then.
    if (!node.isConnected || node.closest(INACCESSIBLE)) return null;
    if (node.matches('[aria-hidden="true"], [hidden], [role="none"], [role="presentation"]')) return null;
    // Do not replace visible text, explicit ARIA, associated labels, image alt,
    // or a descendant's name with a (possibly more verbose) hover description.
    // Ignore only our own fallback, without removing it and invalidating styles.
    const label = node.getAttribute("aria-label");
    if ((label !== null && label !== generatedNames.get(node)) || node.hasAttribute("aria-labelledby")) return null;
    if (node instanceof HTMLImageElement && node.hasAttribute("alt")) return null;
    const field = node instanceof HTMLInputElement || node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement;
    if (field && node.labels?.length) return null;
    if (node instanceof HTMLInputElement &&
      (["submit", "reset"].includes(node.type) || (node.type === "button" && node.value))) return null;
    if (node instanceof HTMLInputElement && node.type === "image" && node.alt) return null;
    // A select's options and a textarea's contents are values, not names.
    if (!field && Array.from(node.childNodes).some((child) => hasContentName(child, labels))) return null;
    return title;
  };

  const adopt = (node: HTMLElement, title: string | null) => {
    if (title === null) {
      titles.delete(node);
      writeAttribute(node, TITLE_DATA, null);
      return;
    }
    titles.set(node, title);
    writeAttribute(node, TITLE_DATA, title);
    // Keep an empty sentinel rather than removing the attribute: React must
    // still emit a mutation when a later render removes or empties its title.
    // It also suppresses Chromium's inherited native tooltip.
    if (title !== "") {
      if (observing && node.isConnected) ownTitleWrites.set(node, (ownTitleWrites.get(node) ?? 0) + 1);
      node.setAttribute("title", "");
    }
  };

  const restore = (node: HTMLElement) => {
    deferredNames.delete(node);
    const title = titles.get(node);
    if (title !== undefined && title !== "" && node.getAttribute("title") === "") {
      node.setAttribute("title", title);
    }
    titles.delete(node);
    writeAttribute(node, TITLE_DATA, null);
    releaseName(node);
  };

  // Compute every accessibility/style read before applying attributes. The label
  // overlay models earlier plans in the original visit order, so nested controls
  // still see a descendant's newly generated (or released) title-derived name.
  const update = (changed: Set<HTMLElement>, removed: Set<HTMLElement>, names: Set<HTMLElement>) => {
    const titlePlans = new Map<HTMLElement, string | null>();
    const namePlans = new Map<HTMLElement, string | null>();
    const labels = new Map<Element, string | null>();
    const planName = (node: HTMLElement, title: string | null) => {
      if (title && node.isConnected && node.closest(INACCESSIBLE)) {
        deferredNames.add(node);
        return;
      }
      deferredNames.delete(node);
      const name = computeName(node, title, labels);
      namePlans.set(node, name);
      const label = node.getAttribute("aria-label");
      labels.set(node, label !== null && label !== generatedNames.get(node) ? label : name);
    };
    for (const node of changed) {
      const title = node.getAttribute("title");
      titlePlans.set(node, title);
      planName(node, title);
    }
    for (const node of removed) planName(node, null);
    for (const node of names) {
      if (removed.has(node)) continue;
      const title = titlePlans.has(node) ? titlePlans.get(node) : titles.get(node);
      if (title !== undefined && title !== null) planName(node, title);
    }
    titlePlans.forEach((title, node) => adopt(node, title));
    removed.forEach(restore);
    namePlans.forEach((name, node) => applyName(node, name));
  };

  const publish = (next: NativeTitleTarget | null) => {
    if (active?.anchor === next?.anchor && active?.label === next?.label &&
      active?.mode === next?.mode) return;
    active = next;
    onTarget(next);
  };

  const resolve = (target = lastTarget) => {
    if (!target?.isConnected || target.closest(EXCLUDED) || target.closest(INACCESSIBLE) ||
      target.closest("[data-ui-tooltip]")) return null;
    for (let node: Element | null = target; node; node = node.parentElement) {
      if (!eligible(node)) continue;
      const label = node.getAttribute(TITLE_DATA);
      // An explicitly empty title blocks inheritance from an ancestor.
      if (label !== null) return label ? { anchor: node, label, mode } : null;
    }
    return null;
  };

  let leaveTimer: number | undefined;
  const clearLeave = () => window.clearTimeout(leaveTimer);
  const insideCard = (target?: EventTarget | null) =>
    target instanceof Element && target.closest(".ui-hover-card");
  const activate = (target: EventTarget | null, nextMode: NativeTitleTarget["mode"]) => {
    clearLeave();
    if (insideCard(target)) return;
    const card = active && document.querySelector(".ui-hover-card");
    if (card?.hasAttribute("data-expanded")) return;
    if (card && nextMode === "pointer" && !(target instanceof Node && active?.anchor.contains(target))) {
      leaveTimer = window.setTimeout(() => {
        lastTarget = target instanceof Element ? target : null;
        mode = nextMode;
        publish(resolve());
      }, 150);
      return;
    }
    lastTarget = target instanceof Element ? target : null;
    mode = nextMode;
    publish(resolve());
  };
  const dismiss = (event?: Event) => {
    if (insideCard(event?.target)) return;
    clearLeave();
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
  const initial = new Set<HTMLElement>();
  collect(document.documentElement, "[title]", (node) => initial.add(node));
  update(initial, new Set(), new Set());
  const observer = new MutationObserver((records) => {
    const changed = new Set<HTMLElement>();
    const removed: Node[] = [];
    const names = new Set<HTMLElement>();
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof HTMLElement) {
        if (record.attributeName === "title") {
          const count = ownTitleWrites.get(record.target) ?? 0;
          if (count) ownTitleWrites.set(record.target, count - 1);
          else if (eligible(record.target)) changed.add(record.target);
        } else {
          // An ancestor visibility swap does not change a control's name. Do
          // not scan/read styles for every control in a retained transcript.
          // Adopted or edited hidden controls still need their first fresh name.
          for (const child of deferredNames) {
            if (record.target.contains(child) && !child.closest(INACCESSIBLE)) names.add(child);
          }
        }
      } else if (record.type === "childList") {
        record.addedNodes.forEach((node) => collect(node, "[title]", (child) => {
          if (!titles.has(child)) changed.add(child);
        }));
        removed.push(...record.removedNodes);
      }
      if (record.type === "childList" || record.type === "characterData" ||
          (record.type === "attributes" && record.attributeName !== "title")) {
        for (let node = record.target instanceof Element ? record.target : record.target.parentElement;
          node; node = node.parentElement) {
          if (node instanceof HTMLElement && titles.has(node) && node.matches(NAMED_CONTROL)) names.add(node);
        }
      }
    }
    const released = new Set<HTMLElement>();
    for (const node of removed) {
      // Include titles not yet written to TITLE_DATA by this batch's adoption.
      if (!node.isConnected) collect(node, `[${TITLE_DATA}], [title]`, (child) => released.add(child));
    }
    update(changed, released, names);
    publish(resolve());
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["title", "aria-hidden", "hidden", "inert"],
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
      clearLeave();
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
