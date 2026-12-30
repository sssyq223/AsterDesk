import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const url = new URL("../src/components/settings/PluginProviderDetails.tsx", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(url, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
});
const provider = { id: "plugin:demo.provider:demo", ownerPluginId: "demo.provider" };
const entry = {
  providerId: provider.id, pluginId: provider.ownerPluginId, pluginName: "Demo",
  category: "Hosted", description: "Relay <em>service</em>",
};

function render(plugin) {
  const state = { plugins: [{ id: provider.ownerPluginId, enabled: true, status: "ready", ...plugin }] };
  const exports = {};
  new Function("require", "exports", outputText)(name => {
    if (name === "react/jsx-runtime") return jsx;
    if (name === "../../stores/app-store") return { useAppStore: select => select(state) };
    throw new Error(name);
  }, exports);
  return renderToStaticMarkup(React.createElement(exports.PluginProviderDetails, { provider }));
}

test("plugin rows show the owner's localized category and plain-text description", () => {
  const html = render({ providerCatalog: [entry] });
  assert.match(html, /Hosted/);
  assert.match(html, /Relay &lt;em&gt;service&lt;\/em&gt;/);
});

test("legacy, unloaded and mismatched declarations do not decorate a provider", () => {
  assert.equal(render({}), "");
  assert.equal(render({ enabled: false, providerCatalog: [entry] }), "");
  assert.equal(render({ status: "load_error", providerCatalog: [entry] }), "");
  assert.equal(render({ providerCatalog: [{ ...entry, pluginId: "other" }] }), "");
  assert.equal(render({ providerCatalog: [{ ...entry, providerId: "another-row" }] }), "");
});
