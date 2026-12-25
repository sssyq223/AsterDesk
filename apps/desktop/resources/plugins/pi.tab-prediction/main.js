// Adapted from PI-Desktop's pi.official-enhancements prediction flow (LGPL-3.0).
const REQUESTS_PER_MINUTE = 3;

function singleLine(value) {
  return typeof value === "string" ? value.replace(/\uFFFC/g, "").replace(/\s+/g, " ").trim() : "";
}

function suggestion(value) {
  const text = singleLine(value)
    .replace(/^(?:suggestion|next message|suggested message|建议)\s*[:：]\s*/i, "")
    .replace(/^["'“”‘’`「」『』]+|["'“”‘’`「」『』]+$/g, "")
    .trim();
  return Array.from(text).slice(0, 120).join("");
}

const pending = new Map();
const seen = new Set();
const requests = [];
let settings;
let effects = Promise.resolve();

// A clear must run after any hand-off already sent to the host before opt-out.
function enqueue(effect) {
  effects = effects.then(effect).catch(() => {
    console.warn("[pi.tab-prediction] Composer operation failed");
  });
  return effects;
}

function updateSettings(next) {
  const wasEnabled = settings?.sessionPredictionsEnabled === true;
  settings = next;
  pending.clear();
  if (wasEnabled && next?.sessionPredictionsEnabled !== true) return enqueue(() => pi.composer?.clearSuggestion());
}

function takeSlot() {
  const now = Date.now();
  while (requests.length && now - requests[0] >= 60_000) requests.shift();
  if (requests.length >= REQUESTS_PER_MINUTE) return false;
  requests.push(now);
  return true;
}

async function onTurnEnded(event) {
  if (settings?.sessionPredictionsEnabled !== true || typeof pi.composer?.suggest !== "function" ||
      typeof pi.composer.predictNextMessage !== "function") return;
  const { sessionId, turnId, reason } = event ?? {};
  if (typeof sessionId !== "string" || !sessionId.trim() || typeof turnId !== "string" || !turnId.trim()) return;

  // Claim the event synchronously. A newer turn supersedes work for this session only.
  const key = JSON.stringify([sessionId, turnId]);
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > 500) seen.delete(seen.values().next().value);
  pending.delete(sessionId);
  if (reason !== "completed") return;
  pending.set(sessionId, event);
  const current = () => pending.get(sessionId) === event;
  let stage = "session read";
  try {
    const visible = await pi.session.getActive();
    if (!current() || visible?.sessionId !== sessionId || !takeSlot()) return;
    stage = "prediction";
    const result = await pi.composer.predictNextMessage({ sessionId, turnId });
    const text = suggestion(result?.text);
    if (!current() || !text) return;
    await enqueue(async () => {
      if (!current()) return;
      const latest = await pi.session.getActive();
      if (!current() || latest?.sessionId !== sessionId || latest.modelKey !== visible.modelKey) return;
      await pi.composer.suggest({ sessionId, turnId, text });
    });
  } catch {
    // Provider and host errors can contain conversation text.
    console.warn(`[pi.tab-prediction] ${stage} failed`);
  } finally {
    if (current()) pending.delete(sessionId);
  }
}

export async function onLoad() {
  settings = await pi.plugin.getSettings();
  pi.events.on("plugin:settingsChanged", updateSettings);
  pi.events.on("session:turnEnded", onTurnEnded);
}

export async function onUnload() {
  pi.events.off("session:turnEnded", onTurnEnded);
  pi.events.off("plugin:settingsChanged", updateSettings);
  // Main owns explicit disable/unload. This hook also runs on normal quit.
  settings = undefined;
  pending.clear();
  seen.clear();
  requests.length = 0;
  await effects;
}
