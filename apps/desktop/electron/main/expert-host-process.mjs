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
const pending = new Map();
let current;
function request(method, params) {
  return new Promise((resolve, reject) => {
    if (pending.size >= 64) throw new Error("Too many expert requests");
    const requestId = String(++sequence);
    pending.set(requestId, { method, resolve, reject });
    try { port.postMessage({ requestId, method, params }); }
    catch (error) { pending.delete(requestId); reject(error); }
  });
}

function reply(data) {
  const operation = pending.get(data.requestId);
  if (!operation) return;
  const { method, resolve, reject } = operation;
  pending.delete(data.requestId);
  if (exact(data, "requestId", "error") && typeof data.error === "string") reject(new Error(data.error));
  else if (exact(data, "requestId", "result") && validReply(method, data.result)) resolve(data.result);
  else reject(new Error("Invalid expert state reply"));
}

function validReply(method, result) {
  if (method === "read") return exact(result, "value");
  if (method === "readFile") return exact(result, "content") && (result.content === null || typeof result.content === "string");
  if (method === "list") return exact(result, "keys") && Array.isArray(result.keys) && result.keys.every(k => typeof k === "string");
  if (method === "readWorkspaceFile") return exact(result, "text") && (result.text === null || typeof result.text === "string");
  return exact(result, "ok") && result.ok === true;
}

// Normalize inside the expert process so only text crosses the runtime boundary.
function toolText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.content)) {
    const texts = value.content.map(block => block && typeof block === "object" && block.type === "text"
      ? String(block.text ?? "") : "").filter(Boolean);
    if (texts.length) return texts.join("\n");
  }
  const text = JSON.stringify(value ?? null, null, 2);
  if (typeof text !== "string") throw new TypeError("Expert tool result is not serializable");
  return text;
}

async function load({ entry, sessionId, binding, tools, checks = [], workspacePath }) {
  if (typeof entry !== "string" || !isAbsolute(entry) || !/\.[cm]?js$/i.test(entry)
    || (workspacePath !== undefined && (typeof workspacePath !== "string" || !isAbsolute(workspacePath)))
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
  const base = {
    sessionId, binding: Object.freeze({ ...binding }), state: storage.state,
    pluginId: binding.pluginId, expertId: binding.expertId, version: binding.boundVersion,
  };
  function context() {
    const command = current;
    const { signal } = command.controller;
    async function readWorkspaceFile(relativePath) {
      signal.throwIfAborted();
      if (current !== command || typeof relativePath !== "string") throw new Error("Invalid expert workspace request");
      const { text } = await request("readWorkspaceFile", { relativePath, commandId: command.id });
      signal.throwIfAborted();
      if (current !== command) throw new Error("Expert command expired");
      return text ?? undefined;
    }
    return Object.freeze({ ...base, signal, ...(workspacePath ? { workspacePath, readWorkspaceFile } : {}) });
  }
  return { sessionId, context, storage, allowed, declared, onActivate, onDeactivate };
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
  if (method === "activate" && isRecord(params) && exact(params, "entry", "sessionId", "binding", "tools",
    ...["checks", "workspacePath"].filter(key => Object.hasOwn(params, key)))) {
    if (started) throw new Error("Expert process already bound");
    started = true;
    const expert = await load(params);
    const { onActivate } = expert;
    try { await invoke(expert, () => onActivate?.(expert.context())); }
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
    if (!handler || !["delivery", "planDraft", "goalStage"].includes(context.surface) || context.sessionId !== expert.sessionId) {
      throw new Error("Invalid expert check");
    }
    return invoke(expert, async () => ({ ok: true, decision: copyJson(await handler(copyJson(context), expert.context())) }));
  }
  if (method === "execute" && exact(params, "name", "args")) {
    const tool = expert.allowed.get(params.name);
    if (!tool) throw new Error("Undeclared expert tool");
    return invoke(expert, async () => {
      const text = toolText(await tool(copyJson(params.args), expert.context()));
      return { text };
    });
  }
  if (method === "flush" && exact(params)) await expert.storage.flush();
  else if (method === "deactivate" && exact(params)) {
    active = undefined;
    const { onDeactivate, storage } = expert;
    finalStorage = storage;
    await invoke(expert, () => onDeactivate?.(expert.context()), true);
    finalStorage = undefined;
  } else throw new Error("Invalid expert command");
  return { ok: true };
}

let commands = Promise.resolve();
port.on("message", ({ data }) => {
  if (!isRecord(data)) return;
  if (typeof data.requestId === "string") return reply(data);
  if (exact(data, "cancel") && current && current.id === data.cancel) {
    current.controller.abort();
    return;
  }
  if (typeof data.id !== "string") return;
  commands = commands.then(async () => {
    const { id } = data;
    current = { id, controller: new AbortController() };
    try {
      if (!exact(data, "id", "method", "params")) throw new Error("Invalid expert command");
      const result = await dispatch(data);
      current.controller.signal.throwIfAborted();
      port.postMessage({ id, result });
    } catch (error) { port.postMessage({ id, error: message(error) }); }
    finally { current = undefined; }
  });
});
