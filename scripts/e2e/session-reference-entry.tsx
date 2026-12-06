import { createInstance } from "i18next";
import { en } from "@asterdesk/i18n";
import { verifySessionReferences } from "./session-references";

declare global { var composerPasteProbe: () => Promise<unknown>; }
globalThis.composerPasteProbe = async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  await verifySessionReferences(i18n);
  return { ok: true, sessionReferenceJourney: true };
};
