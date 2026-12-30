// Dedicated utility process: one binding for its entire lifetime, no plugin host API.
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { copyJson, isRecord } from "./expert-json.mjs";
import { createExpertState } from "./expert-state.mjs";

const port = process.parentPort;
if (!port) throw new Error("Missing expert parent port");

function exact(value, ...keys) {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function message(error) {
  try { return error instanceof Error ? String(error.message) : String(error); }
  catch { return "Expert execution failed"; }
}

// State operations are serialized. Route replies outside the command queue:
// an active hook or tool may itself be waiting on this acknowledgement.
let sequence = 0;
let pending;
function request(method, params) {
  return new Promise((resolve, reject) => {
    if (pending) throw new Error("Concurrent expert state request");
    const requestId = String(++sequence);
    pending = { requestId, method, resolve, reject };
    try { port.postMessage({ requestId, method, params }); }
    catch (error) { pending = undefined; reject(error); }
  });
}

function reply(data) {
  if (!pending || data.requestId !== pending.requestId) return;
  const { method, resolve, reject } = pending;
  pending = undefined;
  if (exact(data, "requestId", "error") && typeof data.error === "string") reject(new Error(data.error));
  else if (exact(data, "requestId", "result") && (method === "read"
    ? exact(data.result, "value") : exact(data.result, "ok") && data.result.ok === true)) resolve(data.result);
  else reject(new Error("Invalid expert state reply"));
}

async function load({ entry, sessionId, binding, tools, checks = [] }) {
  if (typeof entry !== "string" || !isAbsolute(entry) || !/\.[cm]?js$/i.test(entry)
    || !exact(binding, "pluginId", "expertId", "boundVersion")
    || ![sessionId, ...Object.values(binding)].every(s => typeof s === "string" && s.trim())
    || !Array.isArray(checks) || checks.length > 16 || new Set(checks).size !== checks.length
    || !checks.every(s => typeof s === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(s))
    || !Array.isArray(tools) || tools.length > 32 || new Set(tools).size !== tools.length
    || !tools.every(s => typeof s === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(s))) {
    throw new Error("Invalid expert activation");
  }
  const mod = await import(/* @vite-ignore */ pathToFileURL(entry).href);
  const exported = key => mod.default && Object.hasOwn(mod.default, key) ? mod.default[key] : mod[key];
  const onActivate = exported("onActivate");
  const onDeactivate = exported("onDeactivate");
  const handlers = exported("tools");
  if (![onActivate, onDeactivate].every(hook => hook === undefined || typeof hook === "function")) {
    throw new Error("Invalid expert lifecycle hook");
  }
  const allowed = new Map();
  for (const name of tools) {
    const handler = isRecord(handlers) && Object.hasOwn(handlers, name) && handlers[name];
    if (typeof handler !== "function") throw new Error(`Missing expert tool: ${name}`);
    allowed.set(name, handler);
  }
  const declared = new Map();
  const hooks = checks.length ? exported("checks") : undefined;
  for (const id of checks) {
    const handler = isRecord(hooks) && Object.hasOwn(hooks, id) && hooks[id];
    if (typeof handler === "function") declared.set(id, handler);
  }
  const storage = createExpertState(request);
  const ctx = Object.freeze({ sessionId, binding: Object.freeze({ ...binding }), state: storage.state });
  return { ctx, storage, allowed, declared, onActivate, onDeactivate };
}

let started = false;
let active;
let finalStorage;

async function invoke(expert, run, closing = false) {
  let result, failure;
  try { result = await run(); }
  catch (error) { failure = message(error); }
  if (closing) expert.storage.close();
  try { await expert.storage.flush(); }
  catch (error) {
    if (failure !== undefined) throw new Error(`${failure}; flush: ${message(error)}`);
    throw error;
  }
  if (failure !== undefined) throw new Error(failure);
  return result;
}

async function dispatch({ method, params }) {
  if (method === "activate" && (exact(params, "entry", "sessionId", "binding", "tools") ||
      exact(params, "entry", "sessionId", "binding", "tools", "checks"))) {
    if (started) throw new Error("Expert process already bound");
    started = true;
    const expert = await load(params);
    const { onActivate, ctx } = expert;
    try { await invoke(expert, () => onActivate?.(ctx)); }
    catch (error) { expert.storage.close(); throw error; }
    active = expert;
    return { ok: true };
  }
  // A rejected final batch can be retried without rerunning the hook or
  // reopening the process to tools or plugin-owned asynchronous callbacks.
  if (method === "flush" && exact(params) && finalStorage) {
    await finalStorage.flush();
    finalStorage = undefined;
    return { ok: true };
  }
  if (!active) throw new Error("Expert is not active");
  const expert = active;
  if (method === "check" && exact(params, "context")) {
    const context = params.context;
    const handler = expert.declared.get(context?.checkId);
    if (!handler || !["delivery", "planDraft", "goalStage"].includes(context.surface) || context.sessionId !== expert.ctx.sessionId) {
      throw new Error("Invalid expert check");
    }
    return invoke(expert, async () => ({ ok: true, decision: copyJson(await handler(copyJson(context), expert.ctx)) }));
  }
  if (method === "execute" && exact(params, "name", "args")) {
    const tool = expert.allowed.get(params.name);
    if (!tool) throw new Error("Undeclared expert tool");
    return invoke(expert, async () => {
      const text = await tool(copyJson(params.args), expert.ctx);
      if (typeof text !== "string") throw new Error("Expert tool must return a string");
      return { text };
    });
  }
  if (method === "flush" && exact(params)) await expert.storage.flush();
  else if (method === "deactivate" && exact(params)) {
    active = undefined;
    const { onDeactivate, ctx, storage } = expert;
    finalStorage = storage;
    await invoke(expert, () => onDeactivate?.(ctx), true);
    finalStorage = undefined;
  } else throw new Error("Invalid expert command");
  return { ok: true };
}

let commands = Promise.resolve();
port.on("message", ({ data }) => {
  if (!isRecord(data)) return;
  if (typeof data.requestId === "string") return reply(data);
  if (typeof data.id !== "string") return;
  commands = commands.then(async () => {
    const { id } = data;
    try {
      if (!exact(data, "id", "method", "params")) throw new Error("Invalid expert command");
      port.postMessage({ id, result: await dispatch(data) });
    } catch (error) { port.postMessage({ id, error: message(error) }); }
  });
});
