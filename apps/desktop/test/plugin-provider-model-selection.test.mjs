import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

// Real settings page, store, discovery hook and shared model picker; only API edges are fixtures.
const fixture = String.raw`
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from '@asterdesk/i18n/locales/en';
import { ModelConfigPage } from '/src/components/settings/ModelConfigPage';
import { useAppStore } from '/src/stores/app-store';
import { api } from '/src/lib/api';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const q = selector => document.querySelector(selector);
const check = (value, message) => { if (!value) throw Error(message); };
const click = async element => { check(element && !element.disabled, 'click target available'); await act(async () => element.click()); };
const input = async (element, value) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
});
const waitFor = predicate => new Promise((resolve, reject) => {
  const observer = new MutationObserver(checkNow);
  const timer = setTimeout(() => { observer.disconnect(); reject(Error('Timed out: ' + predicate)); }, 3000);
  function checkNow() { if (predicate()) { observer.disconnect(); clearTimeout(timer); resolve(); } }
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  checkNow();
});
const row = id => q('[data-provider-id="' + id + '"]');
const action = (id, label) => row(id)?.querySelector('button[aria-label="' + label + '"]');
const dialog = () => q('[role=dialog]');
const button = text => [...(dialog() ?? document).querySelectorAll('button')].find(item => item.textContent === text);
const binding = id => ({ id, thinkingLevels: [], contextWindow: 64000, maxTokens: 4096 });
const provider = (id, extra = {}) => ({ id, name: id, ownerPluginId: 'fixture-plugin',
  enabled: true, baseUrl: 'https://fixture.invalid/v1', apiStyle: 'responses', authKind: 'api_key',
  headers: { 'X-Fixture': 'read-only' }, hasSecret: true, models: [], ...extra });
let providers = [provider('discovery', { pluginModelsEditable: true, hasSecret: false }),
  provider('static', { models: [binding('static-model')], defaultModelId: 'static-model' }),
  provider('legacy-empty'), provider('retry', { pluginModelsEditable: true }),
  provider('no-auth', { authKind: 'none', hasSecret: false, models: [binding('fixed')], pluginModelsEditable: false }),
  provider('ordinary', { ownerPluginId: undefined, models: [binding('ordinary-model')] })];
const settings = { language: 'en', defaultMode: 'agent', defaultProviderId: 'static', defaultModelId: 'static-model' };
const writes = [], discoveries = [], secrets = [];
let failSave = false, failDiscovery = false, pendingDiscovery, releaseSave;
api.listProviders = async () => ({ providers: structuredClone(providers) });
api.listSessions = async () => ({ sessions: [] });
api.getSettings = async () => settings;
api.getOnboarding = async () => ({ completed: true });
api.listOauthVendors = async () => ({ vendors: [] });
api.modelCatalogStatus = async () => ({ status: { source: 'bundled', modelCount: 2 } });
api.setProviderSecret = async value => {
  secrets.push(value);
  providers = providers.map(p => p.id === value.id ? { ...p, hasSecret: Boolean(value.secretValue) } : p);
};
api.listProviderModels = async value => {
  discoveries.push(value);
  if (value.source === 'cache') return { source: 'cache', models: [] };
  if (pendingDiscovery) return new Promise(resolve => { pendingDiscovery.resolve = resolve; });
  if (failDiscovery) throw Error('Fixture discovery failed');
  return { source: 'remote', models: ['alpha', 'beta'].map(modelId => ({ modelId, displayName: modelId,
    providerId: value.providerId, capabilities: ['text'], source: 'discovered', contextWindow: 128000, maxTokens: 8192 })) };
};
api.updateProvider = async value => {
  writes.push(structuredClone(value));
  check(Object.keys(value).sort().join(',') === 'defaultModelId,id,models', 'model-only update payload');
  if (failSave) throw Error('Fixture save failed');
  if (releaseSave === null) await new Promise(resolve => { releaseSave = resolve; });
  providers = providers.map(p => p.id === value.id ? { ...p, ...structuredClone(value) } : p);
  return { provider: structuredClone(providers.find(p => p.id === value.id)) };
};
async function verify() {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } } });
  const copy = en.settings;
  useAppStore.setState({ providers: structuredClone(providers), settings });
  const app = createRoot(q('#root'));
  await act(async () => app.render(<ModelConfigPage />));
  check(action('static', copy.editProvider)?.disabled, 'static plugin edit locked');
  check(action('legacy-empty', copy.editProvider)?.disabled, 'missing host hint stays locked');
  for (const id of ['static', 'legacy-empty', 'no-auth']) {
    check(!action(id, copy.pluginProviderSelectModels), 'only an affirmative live Host hint exposes model selection');
  }
  check(!action('ordinary', copy.editProvider)?.disabled, 'ordinary provider edit preserved');
  for (const id of ['discovery', 'static', 'retry']) {
    check(action(id, copy.enabledToggle)?.disabled && action(id, copy.delete)?.disabled, 'plugin enabled/delete locked');
  }
  await click(action('discovery', copy.pluginProviderKey));
  await input(row('discovery').querySelector('input[type=password]'), 'fixture-key');
  await click([...row('discovery').querySelectorAll('button')].find(b => b.textContent === copy.save));
  check(secrets.length === 1 && secrets[0].id === 'discovery', 'key stored through credential API');
  if (!dialog()) {
    const entry = action('discovery', copy.pluginProviderSelectModels ?? 'Select models');
    check(entry && !entry.disabled, 'pure discovery provider must expose model selection after key save');
    await click(entry);
  }
  await waitFor(() => q('.provider-models-row-id')?.textContent === 'alpha');
  check(dialog().textContent.includes('discovery'), 'provider identity visible');
  check(!dialog().querySelector('input[type=password]') && !dialog().querySelector('.provider-setup-credentials'), 'no editable plugin configuration fields');
  check(button(copy.save).disabled, 'empty selection cannot save');
  await click(q('.provider-models-list input[type=checkbox]'));
  await click(button(copy.save));
  check(!dialog(), 'save returns to settings');
  check(writes.length === 1 && writes[0].models[0].id === 'alpha' && writes[0].defaultModelId === 'alpha', 'selected binding and first-model default saved');
  check(providers[0].name === 'discovery' && providers[0].enabled && providers[0].headers['X-Fixture'] === 'read-only', 'plugin fields preserved');
  await act(async () => app.render(<ModelConfigPage key="reloaded" />));
  await act(async () => useAppStore.getState().refreshProviders());
  await click(action('discovery', copy.pluginProviderSelectModels));
  check(q('.provider-chosen-list').textContent.includes('alpha'), 'reopening uses refreshed host selection');
  await waitFor(() => q('.provider-models-row-id')?.textContent === 'alpha');
  await click(q('.provider-models-list li:nth-child(2) input[type=checkbox]'));
  await click(button(copy.cancel));
  check(writes.length === 1, 'cancel discards draft');
  await click(action('discovery', copy.pluginProviderSelectModels));
  check(!q('.provider-chosen-list').textContent.includes('beta'), 'cancelled selection does not leak');
  failSave = true;
  await click(button(copy.save));
  check(dialog()?.querySelector('[role=alert]')?.textContent.includes('Fixture save failed'), 'save failure stays visible and retryable');
  check(q('.provider-chosen-list').textContent.includes('alpha'), 'save failure preserves the draft selection');
  failSave = false;
  releaseSave = null;
  await act(async () => { button(copy.save).click(); button(copy.save)?.click(); });
  check(writes.length === 3 && button(copy.cancel).disabled, 'duplicate save prevented and close blocked while saving');
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  check(dialog(), 'Escape cannot dismiss in-flight save');
  await act(async () => releaseSave());
  check(!dialog(), 'retry completes');
  failDiscovery = true;
  await click(action('retry', copy.pluginProviderSelectModels));
  await waitFor(() => dialog()?.textContent.includes('Fixture discovery failed'));
  check(!button(copy.save) || button(copy.save).disabled, 'discovery failure does not save an empty selection');
  failDiscovery = false;
  await click(q('.provider-models-reload'));
  await waitFor(() => q('.provider-models-row-id')?.textContent === 'alpha');
  await click(q('.provider-models-list input[type=checkbox]'));
  await click(button(copy.save));
  check(writes.at(-1).id === 'retry', 'discovery retries with the saved API key');
  pendingDiscovery = {};
  await click(action('retry', copy.pluginProviderSelectModels));
  await waitFor(() => Boolean(pendingDiscovery.resolve));
  await click(button(copy.cancel));
  const refresh = pendingDiscovery.resolve;
  pendingDiscovery = undefined;
  await click(action('discovery', copy.pluginProviderSelectModels));
  await act(async () => refresh({ source: 'remote', models: [{ modelId: 'stale', displayName: 'stale' }] }));
  check(!dialog().textContent.includes('stale'), 'late discovery from closed dialog is isolated');
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  check(!dialog(), 'Escape closes an idle selection dialog');
  await click(action('discovery', copy.pluginProviderKey));
  await click([...row('discovery').querySelectorAll('button')].find(b => b.textContent === copy.pluginProviderKeyRemove));
  check(!dialog() && !providers[0].hasSecret, 'removing key does not reopen model selection');
  const refreshProvider = async patch => {
    providers = providers.map(p => p.id === 'discovery' ? { ...p, ...patch } : p);
    await act(async () => useAppStore.getState().refreshProviders());
  };
  const modelInfo = modelId => ({ modelId, displayName: modelId, providerId: 'discovery', capabilities: ['text'], source: 'discovered' });
  for (const change of [{ baseUrl: 'https://replacement.invalid/v2' }, { apiStyle: 'chat_completions' }]) {
    await refreshProvider({ models: [], defaultModelId: undefined });
    await click(action('discovery', copy.pluginProviderSelectModels));
    await waitFor(() => q('.provider-models-row-id')?.textContent === 'alpha');
    await click(q('.provider-models-list input[type=checkbox]'));
    await refreshProvider({});
    check(q('.provider-chosen-list')?.textContent.includes('alpha'), 'unchanged provider refresh preserves the draft');
    const deferred = {};
    pendingDiscovery = deferred;
    await click(q('.provider-models-reload'));
    check(deferred.resolve, 'old context discovery is in flight');
    pendingDiscovery = undefined;
    await refreshProvider({ ...change, models: [], defaultModelId: undefined });
    check(dialog() && !q('.provider-chosen-list') && button(copy.save).disabled,
      'same-ID endpoint or effective style change must discard the old model draft');
    await act(async () => deferred.resolve({ source: 'remote', models: [modelInfo('obsolete')] }));
    check(!dialog().textContent.includes('obsolete') && !q('.provider-chosen-list'), 'retired discovery cannot populate the replacement dialog');
    await waitFor(() => q('.provider-models-list li:nth-child(2) input[type=checkbox]'));
    await click(q('.provider-models-list li:nth-child(2) input[type=checkbox]'));
    await click(button(copy.save));
    check(writes.at(-1).models.length === 1 && writes.at(-1).models[0].id === 'beta' && writes.at(-1).defaultModelId === 'beta',
      'replacement context saves only its fresh selection');
  }
  await refreshProvider({ apiStyle: undefined, models: [], defaultModelId: undefined });
  await click(action('discovery', copy.pluginProviderSelectModels));
  await waitFor(() => q('.provider-models-row-id')?.textContent === 'alpha');
  await click(q('.provider-models-list input[type=checkbox]'));
  await refreshProvider({ apiStyle: 'chat_completions' });
  check(q('.provider-chosen-list')?.textContent.includes('alpha'), 'equivalent effective API styles preserve the draft');
  await click(button(copy.cancel));
  for (const [revoke, restore] of [[{ pluginModelsEditable: false }, { pluginModelsEditable: true }], [{ enabled: false }, { enabled: true }]]) {
    await refreshProvider({ models: [], defaultModelId: undefined });
    await click(action('discovery', copy.pluginProviderSelectModels));
    await waitFor(() => q('.provider-models-row-id')?.textContent === 'alpha');
    await click(q('.provider-models-list input[type=checkbox]'));
    const deferred = {};
    pendingDiscovery = deferred;
    await click(q('.provider-models-reload'));
    check(deferred.resolve, 'revoked context discovery is in flight');
    pendingDiscovery = undefined;
    const count = writes.length;
    await refreshProvider({ ...revoke, models: [], defaultModelId: undefined });
    check(!dialog() && (!action('discovery', copy.pluginProviderSelectModels) || action('discovery', copy.pluginProviderSelectModels).disabled),
      'revoked hint or disabled provider closes model selection and blocks entry');
    await act(async () => deferred.resolve({ source: 'remote', models: [modelInfo('revoked-result')] }));
    check(!dialog() && writes.length === count, 'late discovery cannot revive a revoked context');
    await refreshProvider(restore);
    check(!dialog(), 'restoring availability does not implicitly reopen a revoked dialog');
    await click(action('discovery', copy.pluginProviderSelectModels));
    check(!q('.provider-chosen-list') && button(copy.save).disabled, 'restored availability starts with Host bindings, not the revoked draft');
    await click(button(copy.cancel));
  }
  check(discoveries.every(value => value.providerId && !value.apiKey), 'discovery uses saved provider credentials, never a typed key');
  await act(async () => app.unmount());
}
verify().then(() => { q('#result').textContent = 'passed'; }, error => { q('#result').textContent = String(error.stack || error); });
`;

test("plugin discovery models: key → select → save/reopen, locked configuration, cancel and failures", {
  timeout: 120000, skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to Chromium",
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "plugin-provider-model-selection-"));
  try {
    const entry = join(dir, "fixture.jsx");
    writeFileSync(entry, fixture);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { dedupe: ["react", "react-dom", "react-i18next", "i18next", "@asterdesk/shared", "@asterdesk/i18n"] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "PluginProviderModelsFixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><pre id="result">unfinished</pre><div id="root"></div>
      <script>window.onerror = message => document.querySelector('#result').textContent = message;</script>
      <script>${script.replaceAll("</script", "<\\/script")}</script>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=15000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(dom.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "passed");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
