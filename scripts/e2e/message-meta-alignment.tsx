import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import type { UiMessage } from "@asterdesk/shared";
import { AssistantTurn } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Message meta alignment: ${message}`);
}

/** A zero-height inline marker measures the text baseline, not its line box.
 * Wrap only the anonymous text flex item: this preserves its inherited metrics
 * and flex baseline while making the otherwise anonymous baseline observable. */
function baseline(element: HTMLElement) {
  const text = [...element.childNodes].find(node => node.nodeType === Node.TEXT_NODE);
  assert(text, "expected direct model/timestamp text");
  const span = document.createElement("span");
  text.replaceWith(span);
  span.append(text);
  const marker = document.createElement("span");
  marker.style.cssText = "display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline";
  span.append(marker);
  return { y: () => marker.getBoundingClientRect().top, restore: () => span.replaceWith(text) };
}

/** Real turn: stream -> finish -> focus actions -> resize/scale -> reopen. */
export async function messageMetaAlignmentProbe() {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: en } }, interpolation: { escapeValue: false } });
  const previousSettings = useAppStore.getState().settings;
  const previousTheme = document.documentElement.getAttribute("data-theme");
  const previousScale = document.documentElement.style.getPropertyValue("--font-scale");
  const container = document.createElement("div");
  container.className = "thread-content assistant-conversation";
  container.style.cssText = "position:fixed;top:0;left:0;z-index:2147483647";
  document.body.append(container);
  const errors: unknown[] = [];
  const root = createRoot(container, { onUncaughtError: error => errors.push(error) });
  const createdAt = new Date().toISOString();
  const user: UiMessage = { id: "meta-user", role: "user", content: "Check alignment", createdAt };
  const response: UiMessage = { id: "meta-answer", role: "assistant", content: "Completed answer.", createdAt, modelId: "GPT-6.1 Sol", status: "complete" };
  const render = (active: boolean, modelId: string | undefined = response.modelId) => {
    const entry = buildTranscriptEntries([user, { ...response, modelId, status: active ? "streaming" : "complete" }]).entries.find(item => item.kind === "assistant-turn");
    assert(entry?.kind === "assistant-turn", "turn exists");
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><AssistantTurn entry={entry} isActive={active} /></I18nextProvider>));
    assert(!errors.length, errors.map(String).join("; "));
  };
  const frames = async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  };
  const snapshots: { theme: string; scale: number; width: number; baselineDelta: number; iconDelta: number }[] = [];
  try {
    useAppStore.setState({ settings: { ...previousSettings, thinkingDisplayMode: "detailed", showThinking: false } });
    render(true);
    assert(!container.querySelector(".message-meta-actions"), "streaming response does not expose settled actions");
    render(false);
    for (const theme of ["light", "dark"]) {
      document.documentElement.setAttribute("data-theme", theme);
      for (const scale of [1, 1.5]) {
        document.documentElement.style.setProperty("--font-scale", String(scale));
        for (const width of [720, 280]) {
          container.style.width = `${width}px`;
          // Include a CJK caption and a long caption that wraps the toolbar.
          for (const modelId of ["GPT-6.1 Sol", "模型名称", "A deliberately long model caption that wraps the action toolbar"]) {
            render(false, modelId);
            // Establish the initial hidden style before testing its focus transition.
            // Later cases retain this same focused action node.
            if (snapshots.length === 0) await frames();
            const meta = container.querySelector<HTMLElement>(".message-meta");
            const model = meta?.querySelector<HTMLElement>(".message-meta-chip.model");
            const timestamp = meta?.querySelector<HTMLElement>(".message-action-timestamp");
            const buttons = [...container.querySelectorAll<HTMLButtonElement>(".message-meta-actions > button.copy-btn")];
            assert(meta && model && timestamp && buttons.length === 4, "model, localized timestamp and all four actions exist");
            assert(timestamp.textContent?.includes("今天"), "Chinese timestamp exercises mixed CJK/numeric text");
            buttons[0].focus();
            assert(document.activeElement === buttons[0], "action remains keyboard focusable");
            await frames();
            assert(getComputedStyle(meta.querySelector<HTMLElement>(".message-meta-actions")!).opacity !== "0", "keyboard focus reveals actions");
            const modelBaseline = baseline(model);
            const timeBaseline = baseline(timestamp);
            try {
              const sameLine = model.getBoundingClientRect().right <= timestamp.getBoundingClientRect().left;
              const baselineDelta = Math.abs(modelBaseline.y() - timeBaseline.y());
              const label = `${theme}/${scale}/${width}/${modelId}`;
              if (sameLine) assert(baselineDelta <= 0.75, `${label}: text baseline delta=${baselineDelta}`);
              let iconDelta = 0;
              for (const button of buttons) {
                const box = button.getBoundingClientRect();
                const icon = button.querySelector("svg");
                assert(icon, "action has an SVG glyph");
                const glyph = icon.getBoundingClientRect();
                // SVG's inline baseline is its bottom edge. Align glyphs to the
                // text baseline, without shrinking or translating the hit box.
                const delta = Math.abs(glyph.bottom - timeBaseline.y());
                iconDelta = Math.max(iconDelta, delta);
                assert(delta <= 0.75, `${label}: icon baseline delta=${delta}`);
                assert(box.height >= 24 && box.width >= 26, `${label}: original 26x24 hit target retained`);
                assert(glyph.top >= box.top && glyph.bottom <= box.bottom, "glyph remains inside clickable bounds");
                const hit = document.elementFromPoint(box.left + 2, box.top + box.height / 2);
                assert(hit === button || button.contains(hit), `${label}: button padding hit=${hit?.tagName}.${hit?.className}, box=${JSON.stringify(box.toJSON())}`);
              }
              assert(meta.getBoundingClientRect().right <= container.getBoundingClientRect().right + 1, `${label}: transcript overflow meta=${meta.getBoundingClientRect().right} container=${container.getBoundingClientRect().right}`);
              snapshots.push({ theme, scale, width, baselineDelta: sameLine ? baselineDelta : 0, iconDelta });
            } finally {
              modelBaseline.restore();
              timeBaseline.restore();
            }
          }
        }
      }
    }
    flushSync(() => root.render(null));
    container.style.width = "720px";
    render(false);
    assert(container.querySelectorAll(".message-meta-actions > button.copy-btn").length === 4, "reopened completion retains actions");
    await frames();
    const reopenedModel = container.querySelector<HTMLElement>(".message-meta-chip.model");
    const reopenedTime = container.querySelector<HTMLElement>(".message-action-timestamp");
    assert(reopenedModel && reopenedTime, "reopened footer retains model and timestamp");
    const reopenedModelBaseline = baseline(reopenedModel);
    const reopenedTimeBaseline = baseline(reopenedTime);
    try {
      assert(Math.abs(reopenedModelBaseline.y() - reopenedTimeBaseline.y()) <= 0.75,
        "reopened completion retains aligned text baselines");
    } finally {
      reopenedModelBaseline.restore();
      reopenedTimeBaseline.restore();
    }
    // Explicitly remove the optional model rather than selecting the default.
    const modelLess = { ...response, modelId: undefined };
    const entry = buildTranscriptEntries([user, modelLess]).entries.find(item => item.kind === "assistant-turn");
    assert(entry?.kind === "assistant-turn", "model-less turn exists");
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><AssistantTurn entry={entry} isActive={false} /></I18nextProvider>));
    assert(!container.querySelector(".message-meta-chip.model") && container.querySelector(".message-action-timestamp") && container.querySelectorAll(".message-meta-actions > button.copy-btn").length === 4, "missing model preserves timestamp/actions");
    return { ok: true, cases: snapshots.length, maxTextBaselineDelta: Math.max(...snapshots.map(item => item.baselineDelta)), maxIconBaselineDelta: Math.max(...snapshots.map(item => item.iconDelta)), hitTargets: "26x24 minimum", streamFinishReopen: true };
  } finally {
    flushSync(() => root.unmount());
    container.remove();
    useAppStore.setState({ settings: previousSettings });
    if (previousTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", previousTheme);
    document.documentElement.style.setProperty("--font-scale", previousScale);
  }
}
