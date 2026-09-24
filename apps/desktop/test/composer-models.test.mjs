import assert from "node:assert/strict";
import test from "node:test";

import {
  composerModelBadges,
  composerModelDisplayName,
  composerModelMatchesQuery,
  composerProviderDisplayName,
  composerProviderSearchText,
  composerModelsForProvider,
  modelDisplayName,
  thinkingLevelDisplayName,
} from "../src/lib/composer-models.ts";
import { zhCN } from "../../../packages/i18n/src/locales/zh-CN/index.ts";
import { en } from "../../../packages/i18n/src/locales/en/index.ts";

const binding = (id) => ({
  id,
  contextWindow: 128_000,
  maxTokens: 8_192,
  thinkingLevels: [],
  defaultThinkingLevel: null,
});

const model = (modelId, displayName = modelId) => ({
  modelId,
  displayName,
  providerId: "mimo",
  capabilities: ["text"],
  source: "discovered",
});

test("Composer only lists models configured for the provider", () => {
  const models = composerModelsForProvider(
    {
      id: "mimo",
      models: [binding("claude-opus-4-6"), binding("x-ai/grok-4.6")],
    },
    [
      model("aws/claude-fable-5-006"),
      model("claude-opus-4-6", "Claude Opus 4.6"),
      model("x-ai/grok-4.6", "Grok 4.6"),
    ],
  );

  assert.deepEqual(
    models.map(({ modelId, displayName }) => ({ modelId, displayName })),
    [
      { modelId: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
      { modelId: "x-ai/grok-4.6", displayName: "Grok 4.6" },
    ],
  );
});

test("configured models remain selectable when discovery is unavailable", () => {
  const models = composerModelsForProvider(
    {
      id: "custom",
      models: [binding("my-model-v2")],
    },
    undefined,
  );

  assert.equal(models.length, 1);
  assert.equal(models[0].modelId, "my-model-v2");
  assert.equal(models[0].displayName, "my-model-v2");
});

test("Composer preserves configured order even when discovery returns another order", () => {
  const configured = ["z-custom", "gpt-6-astra", "claude-opus-4-6"];
  const models = composerModelsForProvider(
    { id: "custom", models: configured.map(binding) },
    [model("claude-opus-4-6"), model("gpt-6-astra")],
  );
  assert.deepEqual(models.map(({ modelId }) => modelId), configured);
});

test("legacy providers fall back to their default model binding", () => {
  const models = composerModelsForProvider(
    { id: "legacy", models: [], defaultModelId: "legacy-model" },
    [model("legacy-model", "Legacy model")],
  );

  assert.deepEqual(models.map((item) => item.modelId), ["legacy-model"]);
  assert.equal(models[0].displayName, "Legacy model");
});

test("a configured alias renames the composer row without changing its id", () => {
  const models = composerModelsForProvider(
    {
      id: "deepseek",
      models: [{ ...binding("deepseek-v4-pro"), alias: "  pro  " }],
    },
    [model("deepseek-v4-pro", "DeepSeek V4 Pro")],
  );

  assert.equal(models[0].modelId, "deepseek-v4-pro");
  assert.equal(models[0].displayName, "pro");
});

test("a configured alias is visible before discovery data is available", () => {
  const models = composerModelsForProvider(
    {
      id: "openai",
      models: [{ ...binding("gpt-5.3-codex-spark"), alias: "  Spark  " }],
    },
    undefined,
  );

  assert.equal(models[0].displayName, "Spark");
});

test("the selected label keeps its alias across equivalent model ids", () => {
  assert.equal(
    composerModelDisplayName(
      {
        id: "openai",
        models: [{ ...binding("openai/gpt-5.3-codex-spark"), alias: "Spark" }],
      },
      "gpt-5.3-codex-spark",
      "GPT-5.3 Codex Spark",
    ),
    "Spark",
  );
});

test("the Composer uses a vendor account label for its provider heading", () => {
  assert.equal(
    composerProviderDisplayName({
      name: "Anthropic",
      oauthAccountLabel: "Work account",
    }),
    "Work account",
  );
});

test("the Composer falls back to the provider name without an account label", () => {
  assert.equal(
    composerProviderDisplayName({
      name: "Anthropic",
      oauthAccountLabel: "  ",
    }),
    "Anthropic",
  );
});

test("the Composer searches both the account label and vendor name", () => {
  assert.equal(
    composerProviderSearchText({
      name: "Anthropic",
      oauthAccountLabel: "Work account",
    }),
    "Work account Anthropic",
  );
});

test("an exact binding alias wins over a broader equivalent id match", () => {
  assert.equal(
    composerModelDisplayName(
      {
        id: "openai",
        models: [
          { ...binding("gpt-5.3-codex-spark"), alias: "Base" },
          { ...binding("openai/gpt-5.3-codex-spark"), alias: "Namespaced" },
        ],
      },
      "openai/gpt-5.3-codex-spark",
      "GPT-5.3 Codex Spark",
    ),
    "Namespaced",
  );
});

test("a blank alias leaves the published display name alone", () => {
  const models = composerModelsForProvider(
    {
      id: "deepseek",
      models: [{ ...binding("deepseek-v4-pro"), alias: "   " }],
    },
    [model("deepseek-v4-pro", "DeepSeek V4 Pro")],
  );

  assert.equal(models[0].displayName, "DeepSeek V4 Pro");
});

test("composer model rows expose published reasoning and vision markers", () => {
  assert.deepEqual(
    composerModelBadges({
      modelId: "claude-opus-4-6",
      displayName: "Claude Opus 4.6",
      providerId: "anthropic",
      capabilities: ["text", "reasoning", "vision"],
      reasoning: true,
      modalities: { input: ["text", "image"], output: ["text"] },
    }),
    ["reasoning", "vision"],
  );
  assert.deepEqual(
    composerModelBadges({
      modelId: "text-only",
      displayName: "Text only",
      providerId: "acme",
      capabilities: ["text"],
    }),
    [],
  );
});

test("composer vision marker follows the binding's image-input override (#214)", () => {
  const textOnly = {
    modelId: "grok-auto",
    displayName: "grok-auto",
    providerId: "relay",
    capabilities: ["text"],
  };
  const visionModel = {
    modelId: "grok-4.5",
    displayName: "Grok 4.5",
    providerId: "relay",
    capabilities: ["text", "vision"],
    modalities: { input: ["text", "image"], output: ["text"] },
  };
  const provider = {
    id: "relay",
    models: [
      { ...binding("grok-auto"), supportsImages: true },
      { ...binding("grok-4.5"), supportsImages: false },
    ],
  };
  // Settings → model → Advanced → Image input checked on a model discovered as text-only.
  assert.deepEqual(composerModelBadges(textOnly, provider), ["vision"]);
  // ...and unchecked on a model published as vision-capable.
  assert.deepEqual(composerModelBadges(visionModel, provider), []);
  // No override (or no binding at all): the published capability decides, as before.
  assert.deepEqual(
    composerModelBadges(visionModel, { id: "relay", models: [binding("grok-4.5")] }),
    ["vision"],
  );
  assert.deepEqual(composerModelBadges(textOnly, { id: "relay", models: [] }), []);
  assert.deepEqual(composerModelBadges(visionModel), ["vision"]);
});

test("composer model search matches id, name, family and provider", () => {
  const model = {
    modelId: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    providerId: "anthropic",
    family: "claude-4",
    capabilities: ["text"],
  };
  for (const query of ["opus", "CLAUDE-4", "Anthropic", "  "]) {
    assert.equal(
      composerModelMatchesQuery(model, "Anthropic", query),
      true,
      `expected ${JSON.stringify(query)} to match`,
    );
  }
  assert.equal(composerModelMatchesQuery(model, "Anthropic", "gemini"), false);
});

test("Composer and message metadata share readable fallback names without changing IDs", () => {
  for (const [id, name] of [
    ["gpt-6-astra", "GPT-6 Astra"],
    ["gpt-5.6-sol", "GPT-5.6 Sol"],
    ["gpt-5.6-terra", "GPT-5.6 Terra"],
    ["gpt-5.6-luna", "GPT-5.6 Luna"],
    ["gpt-5.5", "GPT-5.5"],
    ["unknown/private-model-v2", "unknown/private-model-v2"],
  ]) {
    const provider = { id: "custom", models: [binding(id)] };
    const [row] = composerModelsForProvider(provider, [model(id)]);
    assert.equal(row.modelId, id);
    assert.equal(row.displayName, name);
    assert.equal(modelDisplayName(id, provider, [model(id)]), name);
    assert.equal(modelDisplayName(id), name);
  }
});

test("display resolution preserves catalog names and provider-specific aliases", () => {
  const id = "gpt-6-astra";
  const provider = { id: "custom", models: [{ ...binding(id), alias: "My Astra" }] };
  assert.equal(modelDisplayName(id, provider, [model(id, "Published name")]), "My Astra");
  assert.equal(modelDisplayName(id, undefined, [model(id, "Published name")]), "Published name");
  assert.equal(modelDisplayName(id, undefined, [model(`openai/${id}`, "Catalog Astra")]), "Catalog Astra");
  assert.equal(modelDisplayName("openai/gpt-5.6-sol"), "GPT-5.6 Sol");
  assert.equal(modelDisplayName("gpt-5.6-custom"), "gpt-5.6-custom");
  const catalog = [model(`openai/${id}`, "Other name"), model(id, "Exact name")];
  const unaliased = { id: "custom", models: [binding(id)] };
  assert.equal(modelDisplayName(id, unaliased, catalog), "Exact name");
  assert.equal(composerModelsForProvider(unaliased, catalog)[0].displayName, "Exact name");
});

test("thinking display uses localized catalog keys, never changes wire values", () => {
  const levels = ["omit", "off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const translate = (catalog) => (key) => key.split(".").reduce((value, part) => value[part], catalog);
  assert.deepEqual(levels.map((level) => thinkingLevelDisplayName(level, translate(zhCN))),
    ["不传递", "关闭", "极低", "轻度", "中", "高", "极高", "最高"]);
  assert.deepEqual(levels.map((level) => thinkingLevelDisplayName(level, translate(en))),
    ["Do not send", "Off", "Minimal", "Low", "Medium", "High", "Extra high", "Maximum"]);
  assert.equal(thinkingLevelDisplayName("future", () => assert.fail("unknown key")), "future");
});
