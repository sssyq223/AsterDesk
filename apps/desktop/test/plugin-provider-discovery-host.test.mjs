import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostProcess } from "@asterdesk/host-runtime";
import { validateManifest } from "@asterdesk/plugin-sdk";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerProviderIpc } = await import("../electron/main/ipc/provider-ipc.ts");
const binding = id => ({ id, contextWindow: 128000, maxTokens: 8192, thinkingLevels: [] });

for (const authKind of [undefined, "api_key"]) {
test(`discovery-only plugin providers retain an endpoint answer across lifecycle (${authKind ?? "default auth"})`, {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const base = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "provider-discovery-"));
  const path = join(base, "plugin");
  const options = { binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(base, "profile"), onStderr() {} };
  let host = new HostProcess(options);
  t.after(async () => { await host.dispose(); await rm(base, { recursive: true, force: true }); });
  const key = "local-fixture-key";
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (!["/v1/models", "/v1/new/models"].includes(req.url) || req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: req.url.includes("/new/") ? "endpoint-new" : "remote-only", display_name: "Fixture Model" }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const id = "demo.discovery";
  const providerId = `plugin:${id}:gateway`;
  const permissions = ["provider.register"];
  const manifest = { schemaVersion: 1, id, name: "Discovery fixture", version: "1.0.0", main: "index.js", permissions,
    contributes: { providers: [
      { id: "gateway", name: "Gateway", baseUrl, authKind, models: [] },
      { id: "static", name: "Static fixture", baseUrl, models: [{ id: "declared-model" }] },
    ] } };
  assert.equal(validateManifest(manifest).ok, true);
  await mkdir(path);
  await writeFile(join(path, "index.js"), "module.exports = {};");
  await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
  await host.handshake();
  const load = () => host.call("plugins.loadDev", { path, grantedPermissions: permissions });
  await load();
  const row = (await host.call("providers.get", { id: providerId })).provider;
  assert.equal(row.ownerPluginId, id);
  assert.deepEqual(row.models, []);
  assert.equal(row.hasSecret, false);
  assert.equal(row.pluginModelsEditable, true);

  const handlers = new Map();
  const listRuntimeProviders = async () => (await host.call("providers.list")).providers;
  // Only the external published catalog and unused OAuth boundary are inert.
  // IPC, credential lookup, HTTP discovery, cache RPC and persistence are real.
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    modelsDevCatalog: { ensureLoaded: async () => {}, loadLocal: async () => {}, findModel: () => undefined, modelsForProvider: () => [] },
    vendorOAuth: {}, logger: { app() {} }, enrichProvider: value => value,
    listRuntimeProviders, enrichProviderList: async value => value,
    bindingForModel: (provider, modelId) => provider.models?.find(model => model.id === modelId),
  });
  const invoke = (channel, input) => handlers.get(channel)(input);
  const models = source => invoke(IPC.invoke.providersListModels, { providerId, source });
  const staticId = `plugin:${id}:static`;
  const staticRow = (await host.call("providers.get", { id: staticId })).provider;
  assert.notEqual(staticRow.pluginModelsEditable, true);
  await assert.rejects(invoke(IPC.invoke.providersUpdate, { id: staticId, models: [binding("forged")] }), /OWNED_BY_PLUGIN|PERMISSION/i);
  assert.deepEqual((await models("cache")).models, []);
  const saved = await invoke(IPC.invoke.providersSetSecret, { id: providerId, secretValue: key });
  assert.equal(saved.provider.hasSecret, true);
  assert.equal(JSON.stringify(saved).includes(key), false);
  const discovered = await models("refresh");
  assert.equal(discovered.source, "remote");
  assert.deepEqual(discovered.models.map(model => model.modelId), ["remote-only"]);
  assert.equal(requests, 1);
  for (const change of [{ baseUrl: `${baseUrl}/forbidden` }, { name: "forbidden" }, { enabled: false }, { headers: {} }, { authKind: null }, { pluginModelsEditable: true }]) {
    await assert.rejects(invoke(IPC.invoke.providersUpdate, { id: providerId, models: [binding("remote-only")], ...change }), /OWNED_BY_PLUGIN|PERMISSION/i);
  }
  const selected = await invoke(IPC.invoke.providersUpdate, { id: providerId, models: [binding("remote-only")], defaultModelId: "remote-only" });
  assert.deepEqual(selected.provider.models.map(model => model.id), ["remote-only"]);
  const checkSelection = async () => {
    const current = (await host.call("providers.get", { id: providerId })).provider;
    assert.equal(current.pluginModelsEditable, true);
    assert.deepEqual(current.models.map(model => model.id), ["remote-only"]);
    assert.equal(current.defaultModelId, "remote-only");
  };
  const checkCache = async () => {
    const cached = await models("cache");
    assert.equal(cached.source, "cache");
    assert.deepEqual(cached.models.map(model => model.modelId), ["remote-only"]);
    assert.equal(requests, 1, "cache hydration must not contact the endpoint");
    await checkSelection();
  };
  await checkCache();
  await load();
  await checkCache();
  await host.dispose();
  host = new HostProcess(options);
  await host.handshake();
  await checkCache();
  assert.equal((await host.call("providers.get", { id: providerId })).provider.hasSecret, true);
  await host.call("plugins.disable", { id });
  assert.equal((await listRuntimeProviders()).find(provider => provider.id === providerId).enabled, false);
  const disabled = (await host.call("providers.get", { id: providerId })).provider;
  assert.notEqual(disabled.pluginModelsEditable, true);
  assert.deepEqual(disabled.models.map(model => model.id), ["remote-only"]);
  await assert.rejects(invoke(IPC.invoke.providersUpdate, { id: providerId, models: [] }), /OWNED_BY_PLUGIN|PERMISSION/i);
  await host.call("plugins.enable", { id });
  await checkCache();
  manifest.contributes.providers[0].baseUrl = `${baseUrl}/new`;
  await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
  await load();
  assert.deepEqual((await models("cache")).models, [], "an endpoint change invalidates the old catalog");
  assert.deepEqual((await host.call("providers.get", { id: providerId })).provider.models, []);
  assert.equal(requests, 1);
  assert.deepEqual((await models("refresh")).models.map(model => model.modelId), ["endpoint-new"]);
  assert.equal(requests, 2);
  assert.deepEqual((await models("cache")).models.map(model => model.modelId), ["endpoint-new"]);
  await invoke(IPC.invoke.providersUpdate, { id: providerId, models: [binding("endpoint-new")], defaultModelId: "endpoint-new" });
  manifest.contributes.providers[0].apiStyle = "responses";
  await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
  await load();
  assert.deepEqual((await models("cache")).models, [], "an API-style change invalidates the old catalog");
  const changed = (await host.call("providers.get", { id: providerId })).provider;
  assert.deepEqual(changed.models, []);
  assert.equal(changed.defaultModelId ?? null, null);
  assert.deepEqual((await models("refresh")).models.map(model => model.modelId), ["endpoint-new"]);
  assert.equal(requests, 3);
  assert.equal((await host.call("providers.get", { id: providerId })).provider.hasSecret, true);
  await host.call("plugins.uninstall", { id });
  assert.equal((await host.call("providers.get", { id: providerId })).provider, null);
  assert.deepEqual((await host.call("providers.listModels", { providerId })).models, []);
});
}
