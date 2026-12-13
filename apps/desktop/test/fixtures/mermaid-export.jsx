import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { IPC } from "@asterdesk/shared";

import { Markdown } from "../../src/components/Markdown";
import { useAppStore } from "../../src/stores/app-store";
import { standaloneMermaidSvg } from "../../src/lib/mermaid-export";
import "../../src/styles/prose.css";

const previewStyle = {
  "--font-sans": '"Courier New", monospace',
};

const i18n = createInstance();
await i18n.init({ lng: "en", resources: Object.fromEntries(
  ["en", "zh-CN"].map((locale) => [locale, { translation: catalogs[locale] }]),
), interpolation: { escapeValue: false } });
const root = createRoot(document.getElementById("root"));
window.mermaidFixture = {
  standaloneMermaidSvg,
  async openReadme(source) { return this.render(source); },
  async render(source, locale = "en", theme = "light") {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.setProperty("--font-sans", '"Arial", sans-serif');
    await i18n.changeLanguage(locale);
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><section style={previewStyle}><Markdown source={source} /></section></I18nextProvider>));
  },
  toast: () => useAppStore.getState().toasts.at(-1),
};
