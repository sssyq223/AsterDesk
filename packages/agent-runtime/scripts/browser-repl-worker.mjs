import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { EvalFlags, JSException, QuickJS } from "quickjs-wasi";

if (!parentPort) throw new Error("Browser REPL requires a worker thread.");
// quickjs-wasi 3.6.2 calls this option memoryLimit (not memoryLimitBytes).
const vm = await QuickJS.create({ wasm: readFileSync(workerData.wasmPath), memoryLimit: 64 * 1024 * 1024 });
let current;
let callSequence = 0;
const pending = new Map();
const send = (message) => parentPort.postMessage({ id: current?.id, ...message });
const fatal = (error) => {
  if (current && !current.fatal) {
    current.fatal = true;
    send({ type: "fatal", error: String(error).slice(0, 2048) });
  }
};
const resourceError = (message) => /out of memory|allocation failed|stack overflow|memory access out of bounds|unreachable/i.test(message);
// Never dump arbitrary guest values: sparse arrays can expand into enormous
// host arrays despite the guest heap limit. Only bounded primitive strings cross.
const primitiveString = (handle) => {
  if (!handle?.isString) throw new Error("Invalid Browser REPL string protocol.");
  return handle.toString();
};

const output = vm.newFunction("browserReplOutput", (handle) => {
  if (!current || current.fatal) throw new Error("No active Browser REPL evaluation.");
  const text = primitiveString(handle);
  if (typeof text !== "string" || text.length > 65536 || ++current.items > 256 || (current.chars += text.length) > 65536) {
    fatal("Browser REPL output limit exceeded.");
    throw new Error("Browser REPL output limit exceeded.");
  }
  send({ type: "output", text });
  return vm.undefined;
});
const dispatch = vm.newFunction("browserReplDispatch", (handle, action, gesture, tabId) => {
  // This callback is registered once, but deliberately reads CURRENT on every
  // invocation. Functions retained by earlier cells never retain permissions.
  if (!current || current.fatal) throw new Error("No active Browser REPL evaluation.");
  const args = primitiveString(handle);
  if (typeof args !== "string" || args.length > 65536 || ++current.calls > 32 || pending.size >= 8) {
    fatal("Browser REPL browser call limit exceeded.");
    throw new Error("Browser REPL browser call limit exceeded.");
  }
  const deferred = vm.newPromise();
  const callId = ++callSequence;
  pending.set(callId, { deferred, id: current.id });
  send({ type: "call", callId, args, action: primitiveString(action), gesture: primitiveString(gesture), tabId: primitiveString(tabId) });
  return deferred.handle;
});
vm.setProp(vm.global, "__browserReplOutput", output);
vm.setProp(vm.global, "__browserReplDispatch", dispatch);
output.dispose();
dispatch.dispose();
// Host callbacks and captured intrinsics are inaccessible after bootstrap.
// No module loader, extensions, Node, timers or network APIs are installed.
const exceeded = vm.newFunction("browserReplSerializationLimit", () => {
  fatal("Browser REPL serialization limit exceeded.");
  return vm.undefined;
});
vm.setProp(vm.global, "__browserReplSerializationLimit", exceeded);
exceeded.dispose();
const failed = vm.newFunction("browserReplSerializationFailure", () => {
  fatal("Browser REPL completion/rejection serialization failed.");
  return vm.undefined;
});
vm.setProp(vm.global, "__browserReplSerializationFailure", failed);
failed.dispose();
const bootstrap = vm.evalCode(`(() => {
  const output = globalThis.__browserReplOutput;
  const dispatch = globalThis.__browserReplDispatch;
  const exceeded = globalThis.__browserReplSerializationLimit;
  const failed = globalThis.__browserReplSerializationFailure;
  delete globalThis.__browserReplOutput;
  delete globalThis.__browserReplDispatch;
  delete globalThis.__browserReplSerializationLimit;
  delete globalThis.__browserReplSerializationFailure;
  const stringify = JSON.stringify, parse = JSON.parse, string = String;
  const isArray = Array.isArray, ErrorType = Error, TypeErrorType = TypeError;
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const trim = Function.prototype.call.bind(String.prototype.trim);
  const define = Object.defineProperty, freeze = Object.freeze;
  const fail = () => { exceeded(); throw new ErrorType("Browser REPL serialization limit exceeded."); };
  const checked = (value, limit) => { if (value.length > limit) fail(); return value; };
  const encode = (value, limit) => {
    let nodes = 0;
    const result = stringify(value, (key, item) => {
      // Reject huge sparse arrays before visiting any elements. A node budget
      // also bounds alias expansion; final escaping/formatting stays in QuickJS.
      if (++nodes > limit || key.length > limit ||
          (typeof item === "string" && item.length > limit) ||
          (isArray(item) && item.length > limit)) fail();
      return item;
    });
    return result === undefined ? undefined : checked(result, limit);
  };
  const format = (value, limit) => checked(typeof value === "string" ? value : (encode(value, limit) ?? string(value)), limit);
  const text = value => output(format(value, 65536));
  const call = (action, input = {}) => {
    if (!input || typeof input !== "object" || isArray(input)) throw new TypeErrorType("Browser input must be an object");
    const args = { ...input, action };
    // The supervisor revalidates the serialized object, including toJSON output.
    const gesture = action === "mouse" ? args.gesture : "";
    const tabId = action === "selectTab" ? args.tabId : "";
    if (action === "selectTab" && (typeof tabId !== "string" || !tabId || trim(tabId) !== tabId)) {
      throw new TypeErrorType("selectTab requires an exact non-empty tabId from tabs.");
    }
    return dispatch(encode(args, 65536), action, gesture, tabId);
  };
  const tab = freeze({
    tabs: () => call("tabs"),
    select: tabId => call("selectTab", { tabId }),
    navigate: input => call("navigate", typeof input === "string" ? { url: input } : input),
    snapshot: () => call("snapshot"),
    click: input => call("click", typeof input === "string" ? { uid: input } : input),
    fill: input => call("fill", input),
    evaluate: input => call("evaluate", input),
    console: input => call("console", input),
    capabilities: () => call("capabilities"),
    wait: input => call("wait", input),
    mouse: Object.freeze({
      move: (x, y) => call("mouse", { gesture: "move", x, y }),
      click: (x, y) => call("mouse", { gesture: "click", x, y }),
      drag: (x, y, toX, toY, steps = 8) => call("mouse", { gesture: "drag", x, y, toX, toY, steps }),
      scroll: (x, y, deltaY, deltaX = 0) => call("mouse", { gesture: "scroll", x, y, deltaY, deltaX }),
    }),
    hover: input => call("hover", input),
    download: input => call("download", input),
    press: input => call("press", input),
    viewport: input => call("viewport", input),
    cdp: input => call("cdp", input),
  });
  const log = (...values) => {
    let result = "";
    for (let i = 0; i < values.length; i++) result = checked(result + (i ? " " : "") + format(values[i], 65536), 65536);
    output(result);
  };
  for (const [name, value] of [
    ["tab", tab], ["text", text], ["console", freeze({ log, error: log, warn: log })],
  ]) define(globalThis, name, { value, writable: false, configurable: false });
  // Catch inside QuickJS: JSException itself eagerly coerces thrown values on
  // the host, before a host-side catch could size-bound those conversions.
  const guarded = callback => value => {
    try { return callback(value); }
    catch { failed(); return undefined; }
  };
  return {
    decode: guarded(value => parse(value)),
    completion: guarded(wrapped => encode(wrapped.value, 131072)),
    rejection: guarded(value => {
      const result = value && (typeof value === "object" || typeof value === "function") && "message" in value
        ? format(value.name ?? "Error", 131072) + ": " + format(value.message, 131072)
        : format(value, 131072);
      return slice(checked(result, 131072), 0, 2048);
    }),
  };
})()`, "browser-repl-bootstrap.js");
const decoder = bootstrap.getProp("decode");
const completionEncoder = bootstrap.getProp("completion");
const rejectionEncoder = bootstrap.getProp("rejection");
bootstrap.dispose();

function report(handle, rejected) {
  let encoded;
  try {
    encoded = vm.callFunction(rejected ? rejectionEncoder : completionEncoder, vm.undefined, handle);
    if (current.fatal) return;
    const value = encoded.isUndefined && !rejected ? undefined : primitiveString(encoded);
    // Serialization can invoke getters/toJSON and enqueue jobs. They belong to
    // THIS cell: drain now, then report pending browser calls for cancel/reset.
    vm.executePendingJobs();
    if (current.fatal) return;
    if (rejected && resourceError(value)) fatal(value);
    else send({ type: "done", ok: !rejected, ...(rejected ? { error: value } : { value }), pending: pending.size > 0 });
  } catch (error) {
    // A failed serializer may throw another arbitrary guest object. Never
    // inspect it on the host; reset explicitly rather than carrying its jobs.
    fatal("Browser REPL completion/rejection serialization failed.");
    if (error instanceof JSException) error.dispose();
  } finally { encoded?.dispose(); }
}

async function evaluate(message) {
  if (current || pending.size) throw new Error("Overlapping Browser REPL evaluations.");
  if (!Number.isSafeInteger(message.id) || typeof message.code !== "string" || message.code.length > 32768) throw new Error("Invalid Browser REPL evaluation protocol.");
  current = { id: message.id, fatal: false, calls: 0, chars: 0, items: 0 };
  let completion;
  let settled;
  try {
    completion = vm.evalCode(message.code, "browser-repl-cell.js", EvalFlags.ASYNC);
    const resolving = vm.resolvePromise(completion);
    vm.executePendingJobs();
    settled = await resolving;
    vm.executePendingJobs();
    if (current.fatal) return;
    report("error" in settled ? settled.error : settled.value, "error" in settled);
  } catch (error) {
    if (error instanceof JSException) {
      report(error.handle, true);
      error.dispose();
    } else fatal(String(error));
  } finally {
    if (settled) ("value" in settled ? settled.value : settled.error).dispose();
    completion?.dispose();
    current = undefined;
  }
}

function reply(message) {
  const item = pending.get(message.callId);
  if (!current || current.fatal || !item || item.id !== message.id || current.id !== message.id) return;
  pending.delete(message.callId);
  let value;
  try {
    if (typeof message.error === "string" && message.error.length <= 2048) {
      value = vm.newError(message.error);
      // quickjs-wasi 3.6.2 frees only the invoked resolver. The second
      // settlement is a Promise no-op but releases the other native handle.
      item.deferred.reject(value);
      item.deferred.resolve(vm.undefined);
    } else if (typeof message.value === "string" && message.value.length <= 131072) {
      const encoded = vm.newString(message.value);
      try { value = vm.callFunction(decoder, vm.undefined, encoded); }
      finally { encoded.dispose(); }
      if (current.fatal) return;
      item.deferred.resolve(value);
      item.deferred.reject(vm.undefined);
    } else throw new Error("Invalid Browser REPL reply protocol.");
    vm.executePendingJobs();
  } catch (error) {
    fatal(error instanceof JSException ? "Browser REPL reply processing failed." : String(error));
    if (error instanceof JSException) error.dispose();
  } finally {
    value?.dispose();
    item.deferred.handle.dispose();
  }
}
parentPort.on("message", (message) => {
  if (message?.type === "run") {
    void evaluate(message).catch((error) => {
      // Unexpected protocol failures must reach the supervisor even when no
      // evaluation could be installed.
      parentPort.postMessage({ type: "fatal", id: message.id, error: String(error) });
    });
  } else if (message?.type === "reply") reply(message);
  else fatal("Invalid Browser REPL worker protocol.");
});
