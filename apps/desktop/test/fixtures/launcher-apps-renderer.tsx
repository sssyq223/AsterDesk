import React from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@asterdesk/i18n";
import { PluginLauncher } from "../../src/components/PluginLauncher";
import "../../../../packages/chat-ui/src/typography.css";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/plugin-launcher.css";

document.documentElement.dataset.surface = "plugin-launcher";
document.documentElement.dataset.theme = "dark";
await i18n.use(initReactI18next).init({
  lng: "en", fallbackLng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

// Observe actual rendered conditions; a deadline diagnoses failures without
// assuming how long React or Electron needs to deliver a particular event.
Object.assign(window, {
  launcherFixture: {
    waitFor(predicate: () => boolean): Promise<void> {
      return new Promise((resolve, reject) => {
        const observer = new MutationObserver(check);
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error(`Launcher condition timed out: ${predicate}`));
        }, 7000);
        function check() {
          if (!predicate()) return;
          clearTimeout(timer);
          observer.disconnect();
          resolve();
        }
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        check();
      });
    },
  },
});

createRoot(document.getElementById("root")!).render(<PluginLauncher />);
