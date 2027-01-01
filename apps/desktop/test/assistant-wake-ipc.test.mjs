import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`export async function resolve(s,c,n){if(s==='@asterdesk/shared/protocol')return n(${JSON.stringify(new URL('../../../packages/shared/src/protocol.ts', import.meta.url).href)},c);return n(s,c)}`));
const { registerAssistantWakeIpc } = await import("../electron/main/ipc/assistant-wake-ipc.ts");
const { IPC, IPC_WHITELIST } = await import("../../../packages/shared/src/protocol.ts");
test("paid wake controls are native main-frame only and not in plugin/internal invoke map", async () => {
  const handlers = new Map(); let calls = 0;
  registerAssistantWakeIpc({
    handle: assert.fail, handleWithEvent: (channel, handler) => handlers.set(channel, handler),
    assertMainWindowSender: event => { if (event.sender.id !== 7) throw Error("PERMISSION_DENIED"); },
  }, { wakeRequest: async input => { calls++; return input; } });
  assert.ok(IPC_WHITELIST.has(IPC.invoke.assistantWake));
  const handler = handlers.get(IPC.invoke.assistantWake), frame = {};
  const event = { sender: { id: 7, mainFrame: frame }, senderFrame: frame };
  assert.deepEqual(await handler(event, { kind: "wake.snapshot" }), { kind: "wake.snapshot" });
  await assert.rejects(handler({ ...event, sender: { id: 8, mainFrame: frame } }, {}), /PERMISSION_DENIED/);
  await assert.rejects(handler({ ...event, senderFrame: {} }, {}), /PERMISSION_DENIED/);
  await assert.rejects(handler({ ...event, senderFrame: null }, {}), /PERMISSION_DENIED/);
  assert.equal(calls, 1);
});
