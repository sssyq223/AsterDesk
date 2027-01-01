const { app, utilityProcess } = require("electron");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { mkdir, writeFile } = require("node:fs/promises");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const [root, binaryPath] = process.argv.slice(-2);
app.setPath("userData", root);
app.disableHardwareAcceleration();
const { ExpertSupervisor } = require(join(root, "supervisor.cjs"));
const output = join(__dirname, "../../out/main");
const binding = { pluginId: "demo.isolation", expertId: "counter", boundVersion: "v1" };
const path = join(root, "package");
const permissions = ["agent.expert", "agent.modelContext"];
const version = { entry: "expert.mjs", privateTools: [{ name: "count", description: "Count", risk: "medium" }] };
const manifest = {
  id: binding.pluginId, name: "Isolation", schemaVersion: 1, version: "1.0.0", main: "index.js", permissions,
  contributes: { modelContext: true, experts: [{ id: "counter", label: "Counter", latest: "v1", versions: { v1: version } }] },
};

async function main() {
  const { HostProcess } = await import("@asterdesk/host-runtime");
  const host = new HostProcess({ binaryPath, dataDir: join(root, "profile"), onStderr() {} });
  const children = [];
  const manager = new ExpertSupervisor(() => {
    const child = utilityProcess.fork(join(output, "expert-host-process.js"));
    children.push(child);
    return child;
  }, 150, 1500);
  let resident;
  try {
    await mkdir(path);
    await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(path, "index.js"), `
      let n = 0;
      module.exports = {
        onLoad() {
          process.parentPort.postMessage({ t: 'event', event: 'fixture.ready' });
        },
        onModelContext() {
          process.parentPort.postMessage({ t: 'res', id: 'unrelated', ok: true, value: null });
          return { text: String(++n) };
        },
      };
    `);
    await writeFile(join(path, "expert.mjs"), `
      let state, calls = 0;
      export async function onActivate(ctx) {
        if (globalThis.pi) throw Error('Unexpected resident API');
        state = await ctx.state.auto('counts', { n: 0 });
        const saved = await ctx.state.readFile('counts');
        if ((saved ?? '0') !== String(state.n)) throw Error('File/KV restoration mismatch');
        if (await ctx.state.readFile('empty') !== undefined) throw Error('Unexpected logical file');
        await ctx.state.writeFile('empty', '');
        if (await ctx.state.readFile('empty') !== '') throw Error('Lost empty file');
        await ctx.state.deleteFile('empty');
        if (await ctx.state.readFile('empty') !== undefined) throw Error('File not deleted');
      }
      export const tools = { async count({ action }, ctx) {
        if (action === 'crash') process.exit(23);
        if (action === 'hang') { process.parentPort.postMessage({ enteredLoop: true }); for (;;) {} }
        state.n++;
        await ctx.state.flush();
        await ctx.state.writeFile('counts', String(state.n));
        if (await ctx.state.readFile('counts') !== String(state.n)) throw Error('File acknowledgement mismatch');
        return { content: [{ type: 'text', text: [ctx.sessionId, state.n, ++calls].join(':') }] };
      } };
    `);
    await host.handshake();
    await host.call("plugins.loadDev", { path, grantedPermissions: permissions });
    resident = utilityProcess.fork(join(output, "plugin-host-process.js"));
    async function residentCall(message) {
      const id = randomUUID();
      const reply = await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          resident.off("message", onMessage);
          resident.off("exit", onExit);
        };
        const onMessage = response => {
          if (response?.t !== "res" || response.id !== id) return;
          cleanup();
          resolve(response);
        };
        const onExit = code => {
          cleanup();
          reject(new Error(`Resident exited during ${message.method ?? message.t}: ${code}`));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Resident timed out during ${message.method ?? message.t}`));
        }, 5000);
        resident.on("message", onMessage);
        resident.once("exit", onExit);
        try {
          resident.postMessage({ ...message, id });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      return reply.value;
    }
    assert.deepEqual(await residentCall({
      t: "init", pluginId: manifest.id, pluginPath: path, main: manifest.main, manifest,
    }), { pluginId: manifest.id });
    const ping = () => residentCall({ t: "call", method: "modelContext", payload: {} });
    assert.deepEqual(await ping(), { text: "1" });
    const cards = [];
    let decision = "deny";
    host.onNotification((method, params) => {
      if (method !== "permissions.request") return;
      cards.push(params.requestId);
      void host.call("permissions.resolve", { requestId: params.requestId, decision });
    });
    async function start(sessionId) {
      sessionId ??= (await host.call("experts.createPromptSession", { binding, mode: "agent" })).session.id;
      const { expert } = await host.call("experts.forTurn", { sessionId });
      const { turnId } = await host.call("session.beginTurn", { sessionId, providerId: "test", modelId: "test" });
      const { invocationId } = await manager.begin(host, sessionId, turnId, expert);
      return { sessionId, turnId, invocationId };
    }
    const run = (turn, action) => manager.execute(host, turn.turnId, {
      sessionId: turn.sessionId, invocationId: turn.invocationId, name: "count", args: { action }, toolCallId: randomUUID(),
    });
    const end = async turn => {
      await manager.finish(turn.sessionId, turn.turnId, true);
      await host.call("session.endTurn", { turnId: turn.turnId, status: "completed" });
    };
    const a = await start();
    const b = await start();
    assert.notEqual(children[0].pid, children[1].pid);
    await assert.rejects(run(a, "increment"));
    assert.equal(cards.length, 1);
    decision = "allow-once";
    assert.equal((await run(a, "increment")).text, `${a.sessionId}:1:1`);
    assert.equal((await run(b, "increment")).text, `${b.sessionId}:1:1`);
    const retired = once(children[0], "exit");
    await end(a);
    await retired;
    const restored = await start(a.sessionId);
    assert.equal((await run(restored, "increment")).text, `${a.sessionId}:2:1`);
    await assert.rejects(run(restored, "crash"), /exit/i);
    await end(restored);
    assert.equal((await run(b, "increment")).text, `${b.sessionId}:2:2`);
    const next = await start(a.sessionId);
    assert.equal((await run(next, "increment")).text, `${a.sessionId}:3:1`);
    const child = children.at(-1);
    const entered = Promise.withResolvers();
    const onMessage = message => { if (message.enteredLoop) entered.resolve(); };
    child.on("message", onMessage);
    const hung = assert.rejects(run(next, "hang"), /timed out|timeout/i);
    await Promise.race([entered.promise, hung.then(() => assert.fail("loop did not start"))]);
    child.off("message", onMessage);
    assert.deepEqual(await ping(), { text: "2" });
    assert.equal((await run(b, "increment")).text, `${b.sessionId}:3:3`);
    assert.ok(child.pid, "the blocked expert must still be running");
    await hung;
    assert.deepEqual(await ping(), { text: "3" });
    await end(next);
    await end(b);
    assert.equal(cards.length, 9);
    console.log("expert isolation verified");
  } finally {
    await manager.shutdown();
    resident?.kill();
    await host.dispose();
  }
}
app.whenReady().then(main).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
