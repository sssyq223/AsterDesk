function isOfficialSample(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
    if (url.hostname === "platform.r2.fish.audio") return /^\/task\/[a-f0-9]{32}\.mp3$/.test(url.pathname) && !url.search;
    return url.hostname === "c97f3361a1c971323738e24f451a0225.r2.cloudflarestorage.com"
      && /^\/fish-platform-data\/task\/[a-f0-9]{32}\.mp3$/.test(url.pathname);
  } catch { return false; }
}
export async function searchFishVoices(input: unknown) {
  if (!input || typeof input !== "object") throw new Error("Invalid voice search");
  const { query, page } = input as { query?: unknown; page?: unknown };
  if (typeof query !== "string" || query.length > 100 || !Number.isInteger(page) || Number(page) < 1 || Number(page) > 50) throw new Error("Invalid voice search");
  const byId = /^[a-f0-9]{32}$/i.test(query.trim());
  const url = new URL(`https://api.fish.audio/model${byId ? `/${query.trim()}` : ""}`);
  if (!byId) url.search = new URLSearchParams({ page_size: "20", page_number: String(page), type: "tts", sort_by: "task_count", ...(query.trim() ? { title: query.trim() } : {}) }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: "error" });
  if (!response.ok) throw new Error(`Fish voice search failed (${response.status})`);
  const text = await response.text();
  if (text.length > 2_000_000) throw new Error("Voice search response too large");
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== "object") throw new Error("Invalid voice catalog response");
  const items = byId ? [data] : "items" in data && Array.isArray(data.items) ? data.items : null;
  if (!items) throw new Error("Invalid voice catalog response");
  return items.slice(0, 20).flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const v = item as Record<string, unknown>;
    if (typeof v._id !== "string" || !/^[a-f0-9]{32}$/i.test(v._id) || typeof v.title !== "string") return [];
    const sample = Array.isArray(v.samples) ? v.samples.find((s: unknown) => s && typeof s === "object" && "audio" in s && isOfficialSample(s.audio)) : undefined;
    return [{ id: v._id, name: v.title.slice(0, 80) || v._id, sampleUrl: sample && typeof sample.audio === "string" ? sample.audio : undefined }];
  });
}
