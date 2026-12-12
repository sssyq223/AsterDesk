import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { catalogs, flattenCatalog } from "@asterdesk/i18n";
import { type ModelBinding, type ProviderPublic } from "@asterdesk/shared";
import { ModelSelectionPanes, useModelSelection } from "../../src/components/settings/ModelSelectionPanes";
import { ComposerModelPicker } from "../../src/features/chat/composer/ComposerModelPicker";
import { useComposerModelMenu } from "../../src/features/chat/composer/hooks/useComposerModelMenu";
import { api } from "../../src/lib/api";
import { runPaletteCommand } from "../../src/lib/commands";
import { materializeDraftSession, useAppStore } from "../../src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } });
const { providers } = await api.listProviders();
const { sessions } = await api.listSessions();
useAppStore.setState({ providers, sessions, activeSessionId: sessions[0].id,
  settings: { defaultMode: "agent", defaultProviderId: providers[0].id, defaultModelId: "fixture-model" },
  showToast: message => { document.querySelector("#notice")!.textContent = message; } });

const discovery = { status: "ready" as const, models: [] };
function Fixture() {
  const { t } = useTranslation();
  const provider = useAppStore(state => state.providers[0]);
  const active = useAppStore(state => state.sessions.find(s => s.id === state.activeSessionId));
  const activeId = useAppStore(state => state.activeSessionId);
  const [models, setModels] = useState<ModelBinding[]>(provider.models);
  const [wire, setWire] = useState(provider.apiStyle ?? "responses");
  const [saved, setSaved] = useState(0);
  const selection = useModelSelection(discovery, models, setModels);
  const controller = useComposerModelMenu({ mode: "agent", activeSessionId: activeId, provider,
    modelId: "fixture-model", thinkingProvider: provider, thinkingLevel: "off", controlsBlocked: false });
  async function save() {
    const result = await api.updateProvider({ id: provider.id, apiStyle: wire as ProviderPublic["apiStyle"], models: selection.bindingsToPersist });
    if (!result.provider) throw new Error("missing saved provider");
    useAppStore.setState({ providers: [result.provider] });
    setSaved(value => value + 1);
  }
  return <>
    <select id="wire" value={wire} onChange={event => setWire(event.target.value)}>
      <option value="responses">Responses</option><option value="chat_completions">Chat Completions</option>
    </select>
    <ModelSelectionPanes discovery={discovery} selection={selection} listTitle="Fixture models" apiStyle={wire} />
    <button id="save" onClick={() => void save()}>Save settings</button><output id="saved">{saved}</output>
    <button id="toggle-fast" onClick={() => void runPaletteCommand("builtin.session.fast")}>/fast</button>
    <button id="draft" onClick={() => useAppStore.setState({ activeSessionId: null, draftConfiguration: null })}>New task</button>
    <button id="create" onClick={() => void materializeDraftSession()}>Create task</button>
    <output id="session">{active?.id ?? "draft"}</output>
    <ComposerModelPicker t={t} controller={controller} modelLabel="Fixture model" thinkingLabel="Off" thinkingLevel="off"
      selectedProviderId={provider.id} selectedModelId="fixture-model" controlsBlocked={false} onCloseOtherMenus={() => {}} />
    <div id="notice" role="status" />
  </>;
}
Object.assign(window, { fastFixture: { waitFor(predicate: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => { observer.disconnect(); reject(new Error(`Fast condition timed out: ${predicate}`)); }, 7000);
    function check() { if (predicate()) { clearTimeout(timer); observer.disconnect(); resolve(); } }
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    check();
  });
} } });
window.dispatchEvent(new Event("fast-fixture-ready"));
createRoot(document.getElementById("root")!).render(<Fixture />);
