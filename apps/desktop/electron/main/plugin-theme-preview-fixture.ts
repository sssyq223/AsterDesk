import type { PluginThemePreviewInput } from "@asterdesk/plugin-sdk";

/** Version-one fixtures deliberately contain no session, project, or user data.
 * These IDs and result fields are the minimal catalog, not the full app DOM. */
export const themePreviewScenes = [
  { id: "shell", label: "Synthetic shell", components: ["sidebar", "conversation", "composer", "button", "input", "card", "status"] },
  { id: "chat", label: "Synthetic conversation", components: ["conversation", "composer", "button", "input", "status"] },
  { id: "settings", label: "Synthetic settings", components: ["sidebar", "card", "button", "input"] },
  { id: "components", label: "Synthetic controls", components: ["button", "input", "card", "status"] },
];

// Semantic token names and the neutral palettes mirror src/styles/tokens.css.
// Fixtures remain intentionally small; no application bundle/preload is loaded.
export const themePreviewDocument = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
:root{--gray-0:#fff;--gray-50:#f9f9f9;--gray-75:#f3f3f3;--gray-100:#ededed;--gray-300:#afafaf;--gray-500:#5d5d5d;--gray-550:#4f4f4f;--gray-600:#414141;--gray-700:#303030;--gray-750:#282828;--gray-800:#212121;--gray-900:#181818;--gray-1000:#0d0d0d;color-scheme:dark;--ds-bg-primary:#181818;--ds-bg-secondary:#212121;--ds-bg-sidebar:#000;--ds-bg-sidebar-image:none;--ds-text-primary:#fff;--ds-text-secondary:color-mix(in oklab,#fff 70%,transparent);--ds-border-default:color-mix(in oklab,#fff 8%,transparent);--ds-accent:#fff;--font-sans:system-ui}
:root[data-theme="light"]{color-scheme:light;--ds-bg-primary:#fff;--ds-bg-secondary:#f3f3f3;--ds-bg-sidebar:#f7f7f7;--ds-text-primary:#212121;--ds-text-secondary:#5d5d5d;--ds-border-default:#ededed;--ds-accent:#212121}
*{box-sizing:border-box}body{margin:0;font:14px var(--font-sans);color:var(--ds-text-primary);background:var(--ds-bg-primary)}
.app-shell{display:flex;min-height:100vh;background:var(--ds-bg-primary)}.sidebar{width:220px;padding:24px;background-color:var(--ds-bg-sidebar);background-image:var(--ds-bg-sidebar-image)}
.main-content{flex:1;padding:32px}.chat-transcript{min-height:240px}.message{padding:18px;margin:16px 0;border:1px solid var(--ds-border-default);border-radius:12px}
.composer-dock,.settings-card{padding:20px;background:var(--ds-bg-secondary);border:1px solid var(--ds-border-default);border-radius:16px}.composer-dock{--pi-context-used-ratio:0.42}
button,input{font:inherit;color:inherit;border:1px solid var(--ds-border-default);border-radius:8px;padding:10px;margin:8px;background:var(--ds-bg-secondary)}button{cursor:default}
[data-selected="true"]{outline:2px solid var(--ds-accent)}.preview-hover{filter:brightness(1.12)}.status{color:var(--ds-text-secondary)}
</style><style id="theme-css"></style></head><body><div class="app-shell">
<aside class="sidebar sidebar-surface" data-component="sidebar"><h2>Sample workspace</h2><p>New conversation</p><p>Example project</p></aside>
<main class="main-content"><section class="chat-transcript" data-component="conversation"><h1>Theme preview</h1><div class="message">A synthetic user message.</div><div class="message">A synthetic assistant response. No real conversation is loaded.</div></section>
<section class="settings-card" data-component="card"><h2>Appearance</h2><p>Example settings card</p></section>
<section class="composer-dock" data-component="composer"><input data-component="input" aria-label="Sample message" placeholder="Synthetic message"><button data-component="button">Send sample</button><p class="status" data-component="status">Ready · 42% context used (fixture)</p></section>
</main></div></body></html>`;

export type ThemeFixtureRequest = PluginThemePreviewInput & { markers: string[]; scene: string; assets: string[] };

/** Serialized into the isolated fixture only. Keep this function self-contained. */
export async function renderThemeFixture(input: ThemeFixtureRequest) {
  const root = document.documentElement;
  root.dataset.theme = input.base === "light" ? "light" : "dark";
  if (input.markers[0]) root.dataset.pluginTheme = input.markers[0];
  else delete root.dataset.pluginTheme;
  const themeStyle = document.getElementById("theme-css") as HTMLStyleElement;
  themeStyle.textContent = input.css ?? "";
  // Emulate hover through selectors, without rewriting declaration values.
  const hover = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule) rule.selectorText = rule.selectorText.replace(/:hover\b/g, ":is(:hover,.preview-hover)");
      else if (rule instanceof CSSGroupingRule) hover(rule.cssRules);
    }
  };
  if (themeStyle.sheet) hover(themeStyle.sheet.cssRules);
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  const nodes = [...document.querySelectorAll<HTMLElement>("[data-component]")];
  const hidden = input.scene === "chat" ? ["sidebar", "card"] : input.scene === "settings" ? ["conversation", "status"] : input.scene === "components" ? ["sidebar", "conversation"] : [];
  for (const node of nodes) {
    node.hidden = hidden.includes(node.dataset.component!);
    node.classList.remove("preview-hover");
    delete node.dataset.selected;
    if (node instanceof HTMLButtonElement || node instanceof HTMLInputElement) node.disabled = false;
  }
  const target = nodes.find(node => node.dataset.component === input.component);
  if (target) {
    if (input.states?.includes("hover")) target.classList.add("preview-hover");
    if (input.states?.includes("selected")) target.dataset.selected = "true";
    if (input.states?.includes("disabled") && (target instanceof HTMLButtonElement || target instanceof HTMLInputElement)) target.disabled = true;
    if (input.states?.includes("focus")) target.focus();
    if (input.action === "interact") target.dataset.selected = target.dataset.selected === "true" ? "false" : "true";
  }
  await document.fonts.ready;
  await Promise.all(input.assets.map(async url => {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => undefined);
  }));
  await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  const describe = (node: HTMLElement) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return { id: node.dataset.component, tag: node.tagName.toLowerCase(), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, styles: { color: style.color, backgroundColor: style.backgroundColor, borderColor: style.borderColor, fontFamily: style.fontFamily }, selected: node.dataset.selected === "true" };
  };
  const visible = nodes.filter(node => node.getClientRects().length);
  if (input.action === "components") return { scene: input.scene, components: visible.map(describe) };
  if (input.action === "hitTest") {
    const node = document.elementFromPoint(input.x ?? 0, input.y ?? 0)?.closest<HTMLElement>("[data-component]");
    return { scene: input.scene, component: node ? describe(node) : null };
  }
  if (input.action === "inspect") return { scene: input.scene, component: target ? describe(target) : null };
  return { ok: true, scene: input.scene, components: visible.map(describe) };
}
