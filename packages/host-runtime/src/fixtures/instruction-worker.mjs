// Controlled runtime boundary for Host instruction cancellation over real stdio.
import { createInterface } from "node:readline";
let currentTurnId;
let nextId = 0;
const pending = new Map();
const instructions = new Map();
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
function proxy(request) {
  const id = `reverse-${++nextId}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ id, method: "host.proxy", params: request });
  });
}
async function handle(msg) {
  if (!msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg); }
    return;
  }
  const params = msg.params ?? {};
  if (msg.method === "test.proxy") {
    const request = params.request;
    const requestId = request.params.requestId;
    const tracked = request.method === "project.instructions.resolve" && typeof requestId === "string";
    const completion = proxy(request);
    if (tracked) instructions.set(requestId, completion);
    try { send({ id: msg.id, result: await completion }); }
    finally { if (tracked && instructions.get(requestId) === completion) instructions.delete(requestId); }
    return;
  }
  if (msg.method === "agent.prompt") currentTurnId = params.turnId;
  if (msg.method === "agent.abort") {
    if (params.turnId && params.turnId !== currentTurnId) {
      send({ id: msg.id, result: { ok: false, aborted: false } });
      return;
    }
    const requests = [...instructions];
    await Promise.all(requests.map(([requestId]) => proxy({
      method: "project.instructions.cancel", sourceSessionId: params.sessionId,
      params: { sessionId: params.sessionId, requestId },
    })));
    await Promise.all(requests.map(([, completion]) => completion));
  }
  send({ id: msg.id, result: { ok: true } });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  handle(JSON.parse(line)).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
});
