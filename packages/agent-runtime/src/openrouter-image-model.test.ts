import { expect, it } from "vitest";
import { getModel } from "@earendil-works/pi-ai/compat";
import { openRouterImageModel } from "./openrouter-image-model.js";

it.each([
  ["google/gemini-2.5-flash-image", "openrouter-chat-images"],
  ["black-forest-labs/flux-3-image", "openrouter-images"],
  ["fixture/private-image", "openrouter-chat-images"],
])("selects the OpenRouter image adapter for %s without replacing the account endpoint", (id, api) => {
  const baseUrl = "https://fixture.invalid/v1";
  const fallback = getModel("openai-codex", "gpt-6.1-sol");
  expect(openRouterImageModel(id, fallback, baseUrl)).toMatchObject({
    type: "image", id, provider: "openrouter", baseUrl, api,
  });
});
