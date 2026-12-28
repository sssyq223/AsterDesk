import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserReplSandbox, type BrowserReplRun } from "./sandbox.js";

const instances: BrowserReplSandbox[] = [];
const call: BrowserReplRun["call"] = async (args) => args;
function sandbox() {
  const instance = new BrowserReplSandbox();
  instances.push(instance);
  return instance;
}
function gate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(instances.splice(0).map((instance) => instance.dispose()));
});

describe("Browser REPL real QuickJS worker", () => {
  it("retains lexical state and closures through the navigate / fill / inspect user path", async () => {
    const vm = sandbox();
    const page: Record<string, unknown> = {};
    const browser: BrowserReplRun["call"] = async (args) => {
      if (args.action === "navigate") page.url = args.url;
      if (args.action === "fill") page[args.uid as string] = args.text;
      return { ...page };
    };
    expect(await vm.run({ code: "let count = 1; const prefix = 'user'; function next() { return prefix + count++; } await tab.navigate('https://example.test');", call: browser })).toMatchObject({ ok: true, reset: false });
    expect(await vm.run({ code: "const value = next(); await tab.fill({uid:'name', text:value}); text(await tab.snapshot()); next();", call: browser })).toMatchObject({ ok: true, value: "user2", output: ['{"url":"https://example.test","name":"user1"}'], reset: false });
    expect(vm.retained).toBe(true);
  });

  it("passes key chords and scoped download commands through the worker", async () => {
    const received: Record<string, unknown>[] = [];
    const result = await sandbox().run({
      code: 'await tab.press({key:"a",ctrl:true,repeat:2}); await tab.download({uid:"link"}); await tab.download({operation:"status",downloadId:"d"});',
      call: async args => { received.push(args); return args; },
    });
    expect(result.ok).toBe(true);
    expect(received).toEqual([
      { action:"press", key:"a", ctrl:true, repeat:2 },
      { action:"download", uid:"link" },
      { action:"download", operation:"status", downloadId:"d" },
    ]);
  });

  it("maps tab listing and exact ID selection without navigation", async () => {
    const received: Record<string, unknown>[] = [];
    expect(await sandbox().run({ code: 'await tab.tabs(); await tab.select("opaque:tab-1"); await tab.snapshot();', call: async args => { received.push(args); return args; } })).toMatchObject({ ok: true, value: { action: "snapshot" } });
    expect(received).toEqual([{ action: "tabs" }, { action: "selectTab", tabId: "opaque:tab-1" }, { action: "snapshot" }]);
  });

  it.each(['undefined', 'null', '42', '{}', '[]', '""', '" "', '" tab-a"', '"tab-a "', '{toString(){return "tab-a"}}'])("rejects invalid select IDs without coercion: %s", async input => {
    const native = vi.fn(call);
    expect(await sandbox().run({ code: `await tab.select(${input});`, call: native })).toMatchObject({ ok: false, reset: false, error: expect.stringContaining("exact non-empty tabId") });
    expect(native).not.toHaveBeenCalled();
  });

  it.each([
    'Object.prototype.toJSON = function(){return {action:"selectTab",tabId:"other-tab"}}; await tab.select("tab-a");',
    'Object.prototype.toJSON = function(){return {action:"selectTab",tabId:42}}; await tab.select("tab-a");',
    'await tab.cdp({method:"DOM.getDocument",params:{tabId:"tab-a"}});',
    'await tab.fill({uid:"u",text:"x",tabId:"tab-a"});',
    'Object.prototype.toJSON = function(){return {action:"selectTab",tabId:"tab-a",params:{tabId:"tab-a"}}}; await tab.select("tab-a");',
    'Object.prototype.toJSON = function(){return {action:"selectTab",tabId:"tab-a",sessionId:"other"}}; await tab.select("tab-a");',
  ])("rejects serialized ID substitution or hidden selectors: %s", async code => {
    const native = vi.fn(call);
    expect(await sandbox().run({ code, call: native })).toMatchObject({ ok: false, reset: true });
    expect(native).not.toHaveBeenCalled();
  });

  it("supports top-level awaited lexical bindings and ordered loop / concurrent calls", async () => {
    const vm = sandbox();
    const order: unknown[] = [];
    let inFlight = 0;
    const browser: BrowserReplRun["call"] = async (args) => {
      expect(++inFlight).toBe(1);
      await setImmediate();
      order.push(args.uid);
      inFlight--;
      return args.uid;
    };
    expect(await vm.run({ code: "let first = await tab.click('a'); for (const uid of ['b','c']) { await tab.click(uid); } const pair = await Promise.all([tab.click('d'),tab.click('e')]); [first, ...pair];", call: browser })).toMatchObject({ ok: true, value: ["a", "d", "e"] });
    expect(order).toEqual(["a", "b", "c", "d", "e"]);
    expect(await vm.run({ code: "[first, pair];", call })).toMatchObject({ ok: true, value: ["a", ["d", "e"]] });
  });

  it("preserves VM after syntax, runtime and lexical redeclaration errors", async () => {
    const vm = sandbox();
    expect((await vm.run({ code: "let kept = 7;", call })).ok).toBe(true);
    for (const code of ["let = ;", "throw new Error('ordinary resource limit exceeded');", "let kept = 8;"]) {
      expect(await vm.run({ code, call })).toMatchObject({ ok: false, reset: false });
      expect(vm.retained).toBe(true);
      expect(await vm.run({ code: "kept;", call })).toMatchObject({ ok: true, value: 7 });
    }
  });

  it("isolates instances and resets VM without resetting the browser page", async () => {
    const a = sandbox(), b = sandbox();
    let url = "";
    const browser: BrowserReplRun["call"] = async (args) => {
      if (args.action === "navigate") url = args.url as string;
      return url;
    };
    await a.run({ code: "const privateValue = 1; await tab.navigate('https://example.test/kept');", call: browser });
    expect(await b.run({ code: "typeof privateValue;", call })).toMatchObject({ value: "undefined" });
    await a.reset();
    expect(a.retained).toBe(false);
    expect(await a.run({ code: "[typeof privateValue, await tab.snapshot()];", call: browser })).toMatchObject({ ok: true, value: ["undefined", "https://example.test/kept"] });
  });

  it("functions from previous cells use the current authorization callback", async () => {
    const vm = sandbox();
    const previous = vi.fn(async () => "old");
    expect((await vm.run({ code: "function inspect() { return tab.snapshot(); }", call: previous })).ok).toBe(true);
    const current = vi.fn(async () => "new");
    expect(await vm.run({ code: "await inspect();", call: current })).toMatchObject({ ok: true, value: "new" });
    expect(previous).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
  });

  it("cancels and drains unawaited actions before returning and resets their closures", async () => {
    const vm = sandbox();
    const started = gate(), aborted = gate(), release = gate();
    let settled = false;
    const running = vm.run({ code: "tab.snapshot().then(() => text('late')); 42;", call: async (_args, signal) => {
      started.resolve();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await release.promise;
      return "late";
    } }).then((value) => { settled = true; return value; });
    await started.promise;
    await aborted.promise;
    expect(settled).toBe(false);
    expect(await vm.run({ code: "1", call })).toMatchObject({ ok: false, error: expect.stringContaining("busy") });
    release.resolve();
    expect(await running).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("not rolled back") });
    expect(vm.retained).toBe(false);
    expect(await vm.run({ code: "text('fresh');", call })).toMatchObject({ ok: true, output: ["fresh"] });
  });

  it.each(["while (true) {}", "await new Promise(() => { function again() { Promise.resolve().then(again); } again(); });"])("terminates CPU and infinite microtask loops: %s", async (code) => {
    const vm = sandbox();
    await vm.run({ code: "1", call }); // Warm up; test the evaluation, not WASM startup.
    expect(await vm.run({ code, timeoutMs: 100, call })).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("deadline") });
    expect(vm.retained).toBe(false);
    expect(await vm.run({ code: "2", call })).toMatchObject({ ok: true, value: 2 });
  });

  it("abort waits for late callback settlement and fences the next evaluation", async () => {
    const vm = sandbox(), controller = new AbortController();
    const started = gate(), release = gate();
    let signal: AbortSignal | undefined;
    let ended = false;
    const running = vm.run({ code: "await tab.snapshot(); text('obsolete');", signal: controller.signal, call: async (_args, currentSignal) => {
      signal = currentSignal;
      started.resolve();
      await release.promise;
      return "obsolete";
    } }).then((result) => { ended = true; return result; });
    await started.promise;
    controller.abort();
    expect(signal?.aborted).toBe(true);
    expect(ended).toBe(false);
    await expect(vm.reset()).rejects.toThrow("busy");
    release.resolve();
    expect(await running).toMatchObject({ ok: false, output: [], reset: true });
    expect(await vm.run({ code: "await tab.snapshot();", call: async () => "current" })).toMatchObject({ ok: true, value: "current", output: [] });
  });

  it.each(["text('x'.repeat(65537));", "for(let i=0;i<257;i++) text('x');"])("bounds output and resets even when guest catches a bridge failure", async (code) => {
    const vm = sandbox();
    const result = await vm.run({ code: `try { ${code} } catch {} 1;`, call });
    expect(result).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("limit") });
    expect(result.output.length).toBeLessThanOrEqual(256);
    expect(result.output.join("").length).toBeLessThanOrEqual(65536);
  });

  it("formats text and console helpers and returns actual last completion", async () => {
    expect(await sandbox().run({ code: "text({a:1}); console.log('log', 2); console.warn('warn'); console.error('error'); ({answer:42});", call })).toMatchObject({ ok: true, output: ['{"a":1}', "log 2", "warn", "error"], value: { answer: 42 } });
  });

  it("exposes no host ambient APIs or arbitrary tools and freezes tab", async () => {
    const vm = sandbox();
    expect(await vm.run({ code: "[typeof process,typeof require,typeof fetch,typeof setTimeout,typeof setInterval,typeof fs,typeof tools,typeof __browserReplDispatch,Object.isFrozen(tab),typeof tab.screenshot];", call })).toMatchObject({ ok: true, value: ["undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", true, "undefined"] });
    expect((await vm.run({ code: "await import('node:fs');", call })).ok).toBe(false);
  });

  it.each([
    "await tab.navigate({url:'https://example.test',sessionId:'foreign'});",
    "await tab.click({uid:'u',turnId:'foreign'});",
    "await tab.cdp({method:'Target.attachToTarget',targetId:'foreign'});",
    "await tab.cdp({method:'Target.attachToTarget',params:{targetId:'foreign'}});",
    "await tab.navigate({toJSON(){return {action:'Bash',command:'bad'}}});",
  ])("validates serialized actions/selectors before native dispatch: %s", async (code) => {
    const native = vi.fn(call);
    expect(await sandbox().run({ code, call: native })).toMatchObject({ ok: false, reset: true });
    expect(native).not.toHaveBeenCalled();
  });

  it.each([
    "await tab.fill({uid:'u',text:'x'.repeat(65536)});",
    "for(let i=0;i<33;i++) await tab.snapshot();",
    "await Promise.all(Array.from({length:9},()=>tab.snapshot()));",
    "'x'.repeat(131073);",
  ])("bounds arguments, call totals, outstanding calls and completion: %s", async (code) => {
    expect(await sandbox().run({ code, call })).toMatchObject({ ok: false, reset: true });
  });

  it("releases settled browser replies across cells beyond the guest heap budget", async () => {
    const vm = sandbox();
    const payload = "a".repeat(112 * 1024);
    const read = async () => payload;
    expect(await vm.run({ code: "let total = 0;", call: read })).toMatchObject({ ok: true });
    for (let cell = 1; cell <= 20; cell++) {
      const result = await vm.run({
        code: "for (let i = 0; i < 32; i++) total += (await tab.snapshot()).length; total;",
        call: read,
      });
      expect(result).toMatchObject({ ok: true, reset: false, value: cell * 32 * payload.length });
    }
  }, 20000);

  it("bounds browser replies and recovers from OOM", async () => {
    const vm = sandbox();
    expect(await vm.run({ code: "await tab.snapshot();", call: async () => "x".repeat(131073) })).toMatchObject({ ok: false, reset: true });
    expect(await vm.run({ code: "const huge = new ArrayBuffer(128 * 1024 * 1024);", call, timeoutMs: 1000 })).toMatchObject({ ok: false, reset: true, error: expect.stringMatching(/memory|allocation/i) });
    expect(await vm.run({ code: "typeof huge;", call })).toMatchObject({ ok: true, value: "undefined" });
  });

  it("rejects overlaps and permanently disposes an active evaluation", async () => {
    const vm = sandbox(), entered = gate();
    const running = vm.run({ code: "await tab.snapshot();", call: async (_args, signal) => {
      entered.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    } });
    await entered.promise;
    expect(vm.retained).toBe(true);
    expect(await vm.run({ code: "1", call })).toMatchObject({ ok: false, reset: false, error: expect.stringContaining("busy") });
    await expect(vm.reset()).rejects.toThrow("busy");
    await vm.dispose();
    expect(await running).toMatchObject({ ok: false, reset: true });
    expect(vm.retained).toBe(false);
    expect(await vm.run({ code: "1", call })).toMatchObject({ ok: false, error: expect.stringContaining("disposed") });
    await vm.reset();
    expect((await vm.run({ code: "1", call })).ok).toBe(false);
  });

  it("allocates lazily, bounds process-wide retained workers, and releases capacity on exit", async () => {
    const retained = Array.from({ length: 4 }, sandbox);
    expect(retained.every((vm) => !vm.retained)).toBe(true);
    for (const vm of retained) expect((await vm.run({ code: "1", call })).ok).toBe(true);
    const extra = sandbox();
    expect(await extra.run({ code: "1", call })).toMatchObject({ ok: false, error: expect.stringContaining("capacity") });
    expect(extra.retained).toBe(false);
    await retained[0]!.reset();
    expect(await extra.run({ code: "1", call })).toMatchObject({ ok: true });
  });

  it("idle expiry destroys only VM and is reusable", async () => {
    const vm = sandbox();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect((await vm.run({ code: "const old = 1;", call })).ok).toBe(true);
    // Worker events remain real. A new run races with reset only until actual exit.
    vi.advanceTimersByTime(10 * 60_000);
    await vi.waitFor(() => expect(vm.retained).toBe(false));
    vi.useRealTimers();
    expect(await vm.run({ code: "typeof old;", call })).toMatchObject({ ok: true, value: "undefined" });
  });

  it("startup worker failure settles and missing WASM leaves no retained kernel", async () => {
    const vm = new BrowserReplSandbox({ assets: {
      workerUrl: new URL("../../scripts/browser-repl-worker.mjs", import.meta.url),
      wasmPath: createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm") + ".missing",
    } });
    instances.push(vm);
    expect(await vm.run({ code: "1", call })).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("worker failed") });
    expect(vm.retained).toBe(false);
  });

  it("maps every tab helper onto the existing Browser action schema", async () => {
    const received: Record<string, unknown>[] = [];
    const code = `
      await tab.navigate({path:'index.html'}); await tab.snapshot();
      await tab.click({uid:'u',snapshotAfter:false}); await tab.fill({uid:'u',text:'v'});
      await tab.evaluate({expression:'document.title'}); await tab.console({limit:3});
      await tab.capabilities(); await tab.wait({selector:'#ready',state:'visible',timeoutMs:0});
      await tab.hover({uid:'u'}); await tab.press({key:'Tab',shift:true,waitFor:{text:'ready'}});
      await tab.viewport({width:400,height:800,deviceScaleFactor:2,mobile:true,touch:true});
      await tab.cdp({method:'Runtime.evaluate',params:{expression:'1'}});
    `;
    expect((await sandbox().run({ code, call: async (args) => { received.push(args); return null; } })).ok).toBe(true);
    expect(received.map((args) => args.action)).toEqual(["navigate", "snapshot", "click", "fill", "evaluate", "console", "capabilities", "wait", "hover", "press", "viewport", "cdp"]);
    expect(received[7]).toMatchObject({ selector: "#ready", state: "visible", timeoutMs: 0 });
    expect(received[10]).toMatchObject({ mobile: true, touch: true });
  });

  it("native denials reject to guest without resetting ordinary state", async () => {
    const vm = sandbox();
    expect(await vm.run({ code: "let preserved = 1; try { await tab.snapshot(); } catch(error) { text(error.message); } preserved;", call: async () => { throw new Error("Permission denied"); } })).toMatchObject({ ok: true, reset: false, value: 1, output: ["Error: Permission denied"] });
    expect(await vm.run({ code: "preserved;", call })).toMatchObject({ ok: true, value: 1 });
  });

  it("invalid JSON native replies reset instead of becoming ordinary guest errors", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await sandbox().run({ code: "await tab.snapshot();", call: async () => cyclic })).toMatchObject({ ok: false, reset: true });
  });

  it.each([
    "new Array(100000000);",
    "throw new Array(100000000);",
    "throw {message:new Array(100000000)};",
  ])("bounds malicious completion/rejection serialization inside the VM: %s", async (code) => {
    const vm = sandbox();
    await vm.run({ code: "const serializationOwned = 1;", call });
    // Warm worker plus a hard deadline makes the pre-fix reproduction safe:
    // the old host-side array traversal cannot run without a bound.
    const result = await vm.run({ code, timeoutMs: 150, call });
    expect(result).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("serialization limit") });
    expect(vm.retained).toBe(false);
    expect(await vm.run({ code: "typeof serializationOwned;", call })).toMatchObject({ ok: true, value: "undefined" });
  });

  it.each([
    "let serializationOwned = 1; ({get value(){Promise.resolve().then(()=>tab.click('u'));return 1}});",
    "let serializationOwned = 1; throw {get message(){Promise.resolve().then(()=>tab.click('u'));return 'failure'}};",
  ])("drains serialization getters under the originating cell and never borrows next-cell authority: %s", async (code) => {
    const vm = sandbox();
    const original = vi.fn(call), next = vi.fn(call);
    const first = await vm.run({ code, call: original });
    const second = await vm.run({ code: "[typeof serializationOwned, await tab.snapshot()];", call: next });
    expect(first).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("pending browser actions") });
    expect(original.mock.calls.map(([args]) => args.action)).toEqual(["click"]);
    expect(next.mock.calls.map(([args]) => args.action)).toEqual(["snapshot"]);
    expect(second).toMatchObject({ ok: true, value: ["undefined", {action:"snapshot"}] });
  });

  it("drains microtasks from serialization that do not dispatch browser calls", async () => {
    const vm = sandbox();
    expect(await vm.run({ code: "let serializedJobs = 0; ({get value(){Promise.resolve().then(()=>{serializedJobs++;text('drained')});return 1}});", call })).toMatchObject({ ok: true, reset: false, output: ["drained"], value: {value:1} });
    expect(await vm.run({ code: "serializedJobs;", call })).toMatchObject({ ok: true, value: 1, output: [] });
  });

  it("keeps serialization intrinsics private even when guest replaces JSON and String", async () => {
    expect(await sandbox().run({ code: "JSON.stringify = () => new Array(100000000); String = () => new Array(100000000); text(3); text(undefined); ({answer:42});", call })).toMatchObject({ ok: true, output: ["3", "undefined"], value: {answer:42} });
  });

  it("serialization failures never inspect a secondary thrown guest object on the host", async () => {
    const vm = sandbox();
    await vm.run({ code: "const secondaryOwned = 1;", call });
    expect(await vm.run({ code: "({get value(){throw new Array(100000000)}});", timeoutMs: 150, call })).toMatchObject({ ok: false, reset: true, error: expect.stringContaining("serialization failed") });
    expect(await vm.run({ code: "typeof secondaryOwned;", call })).toMatchObject({ ok: true, value: "undefined" });
  });

  it("parent cancellation remains reusable and blocks new cells until native drain", async () => {
    const vm = sandbox(), entered = gate(), release = gate();
    const running = vm.run({ code: "const cancelledBinding = 1; await tab.snapshot();", call: async () => {
      entered.resolve();
      await release.promise;
      return null;
    } });
    await entered.promise;
    const cancelled = vm.cancel();
    expect(await vm.run({ code: "1", call })).toMatchObject({ ok: false, error: expect.stringContaining("busy") });
    release.resolve();
    await cancelled;
    expect(await running).toMatchObject({ ok: false, reset: true });
    expect(vm.retained).toBe(false);
    expect(await vm.run({ code: "typeof cancelledBinding;", call })).toMatchObject({ ok: true, value: "undefined" });
  });

  it.each([
    "await tab.navigate({url:'https://example.test',toJSON(){return {action:'click',uid:'u'}}});",
    "Object.prototype.toJSON = function(){return {action:'click',uid:'u'}}; await tab.navigate('https://example.test');",
  "Object.prototype.toJSON = function(){return {action:'mouse',gesture:'click',x:1,y:1}}; await tab.mouse.move(1,1);",
  ])("rejects serialized helper action replacement before dispatch: %s", async (code) => {
    const native = vi.fn(call);
    expect(await sandbox().run({ code, call: native })).toMatchObject({ ok: false, reset: true });
    expect(native).not.toHaveBeenCalled();
  });

  it("rejects oversized source and pre-aborted cells without allocating", async () => {
    const vm = sandbox();
    expect((await vm.run({ code: " ".repeat(32769), call })).ok).toBe(false);
    expect((await vm.run({ code: "1", call, signal: AbortSignal.abort() })).ok).toBe(false);
    expect(vm.retained).toBe(false);
  });
});

it("keeps a frozen mouse across cells and sends one bounded action per gesture", async () => {
  const vm = sandbox();
  const calls: unknown[] = [];
  const run = (code: string) => vm.run({ code, call: async args => { calls.push(args); return true; } });
  expect(await run("const mouse = tab.mouse; Object.isFrozen(mouse)")).toMatchObject({ ok: true, value: true });
  expect(await run("await mouse.move(1,2); await mouse.click(3,4); await mouse.drag(5,6,7,8); await mouse.scroll(9,10,-120)")).toMatchObject({ ok: true });
  expect(calls).toEqual([
    { action: "mouse", gesture: "move", x: 1, y: 2 },
    { action: "mouse", gesture: "click", x: 3, y: 4 },
    { action: "mouse", gesture: "drag", x: 5, y: 6, toX: 7, toY: 8, steps: 8 },
    { action: "mouse", gesture: "scroll", x: 9, y: 10, deltaY: -120, deltaX: 0 },
  ]);
});
