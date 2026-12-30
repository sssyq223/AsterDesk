import { generateAssistantProfile } from "./assistant-profile-extraction.js";
import { parseAssistantProfileContext } from "./assistant-profile-context.js";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";

/** One isolated, tool-free extraction. Never open or mutate a chat transcript. */
export async function extractDailyProfile(provider: RuntimeProviderConfig, sessionId: string,
  day: string, raw: unknown, signal: AbortSignal) {
  const context = parseAssistantProfileContext(raw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !context?.sources.some(s => s.scope === "daily")) {
    throw Error("Invalid daily profile context");
  }
  const model = buildProviderModel(provider);
  const result = await generateAssistantProfile({
    binding: { provider, model, models: createProviderModels(provider, model), sessionId },
    messages: [], dailyDate: day, context,
  }, signal);
  if (result.status !== "completed" || !result.chunks || result.failedChunks) {
    throw Error("Daily profile extraction failed");
  }
  const dates = new Set(context.sources.filter(s => s.scope === "daily").map(s => s.id));
  return result.candidates.filter(c => c.evidenceSource && dates.has(c.evidenceSource.memoryId));
}
