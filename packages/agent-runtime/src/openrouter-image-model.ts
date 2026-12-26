import type { Api, ImageApi, ImageModel, Model } from "@earendil-works/pi-ai";
import { getImageModels } from "@earendil-works/pi-ai/compat";

/** The 0.85.1 fallback used chat completions. Only catalogued models opt into /images. */
export function openRouterImageModel(id: string, fallback: Model<Api>, baseUrl: string): ImageModel<ImageApi> {
  const known = getImageModels("openrouter").find(model => model.id === id);
  if (known) return { ...known, baseUrl };
  return {
    type: "image", provider: "openrouter", id, name: id, baseUrl,
    api: "openrouter-chat-images", input: fallback.input, cost: fallback.cost,
    output: ["image", "text"],
  };
}
