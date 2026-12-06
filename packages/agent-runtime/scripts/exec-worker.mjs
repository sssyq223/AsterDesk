import { parentPort, workerData } from "node:worker_threads";

// Bound the pinned codemode worker's bridge before messages reach the sidecar.
// VM heap limits alone do not bound accumulated output on the receiving thread.
if (!parentPort) throw new Error("exec worker requires a worker thread.");
const post = parentPort.postMessage.bind(parentPort);
const maxChars = 64 * 1024;
let outputChars = 0;
let outputItems = 0;
let calls = 0;
let stopped = false;
parentPort.postMessage = (message) => {
  if (stopped) return;
  let failure;
  if (message?.type === "output") {
    if (message.item?.type !== "text") failure = "exec supports text output only.";
    else {
      outputChars += message.item.text.length;
      if (outputChars > maxChars || ++outputItems > 256) failure = "exec output exceeded its bridge budget.";
    }
  } else if (message?.type === "call") {
    if (++calls > 128 || (message.args?.length ?? 0) > maxChars) failure = "exec call exceeded its bridge budget.";
  } else if (message?.type === "done" && message.ok) {
    if ((message.value?.length ?? 0) > maxChars || (message.writes?.length ?? 0) > maxChars) failure = "exec return value exceeded its bridge budget.";
  }
  if (failure) {
    stopped = true;
    Atomics.store(new Int32Array(workerData.interrupt), 0, 1);
    post({ type: "crash", message: failure });
    return;
  }
  post(message);
};
await import("@earendil-works/pi-codemode/worker");
