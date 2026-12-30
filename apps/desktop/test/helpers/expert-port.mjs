import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

// Substitute only the Electron port transport when running in Node.
const childFile = new URL("../../electron/main/expert-host-process.mjs", import.meta.url).href;
export function child() {
  const processHandle = spawn(process.execPath, ["--input-type=module", "-e", `
    process.parentPort = {
      on: (event, fn) => process.on(event, data => fn({ data })),
      postMessage: value => process.send(value),
    };
    await import(${JSON.stringify(childFile)});
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const events = new EventEmitter();
  processHandle.on("message", message => events.emit("message", message));
  processHandle.on("exit", () => events.emit("exit"));
  events.postMessage = message => processHandle.send(message);
  events.kill = () => processHandle.kill();
  return events;
}
