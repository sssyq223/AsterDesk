import type { WebContents } from "electron";

export function browserError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

const KEYS: Record<string, { code: string; windowsVirtualKeyCode: number; text?: string }> = {
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Home: { code: "Home", windowsVirtualKeyCode: 36 },
  End: { code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { code: "PageDown", windowsVirtualKeyCode: 34 },
  Insert: { code: "Insert", windowsVirtualKeyCode: 45 },
  Space: { code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

for (const key of "abcdefghijklmnopqrstuvwxyz0123456789") {
  const upper = key.toUpperCase();
  KEYS[key] = { code: /[0-9]/.test(key) ? "Digit" + key : "Key" + upper, windowsVirtualKeyCode: upper.charCodeAt(0), text: key };
}
for (let i = 1; i <= 12; i++) KEYS["F" + i] = { code: "F" + i, windowsVirtualKeyCode: 111 + i };

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw browserError("INVALID_ARGUMENT", "Expected browser automation options");
  return input as Record<string, unknown>;
}
function integer(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw browserError("INVALID_ARGUMENT", `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}
function mouseNumber(value: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw browserError("INVALID_ARGUMENT", name + " is outside the allowed range");
  }
  return value;
}
function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 4096) throw browserError("INVALID_ARGUMENT", `${name} must be non-empty text (up to 4096 characters)`);
  return value;
}
function boolean(value: unknown, fallback: boolean, name: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw browserError("INVALID_ARGUMENT", `${name} must be boolean`);
  return value;
}

/** Runtime validation is shared by all plugin callers, not just the bundled schema. */
export function parseBrowserAutomation(input: unknown) {
  const args = object(input);
  switch (args.action) {
    case "capabilities": return { action: "capabilities" as const };
    case "mouse": {
      const point = { action: "mouse" as const, x: mouseNumber(args.x, "x"), y: mouseNumber(args.y, "y") };
      const gesture = args.gesture;
      if (gesture === "move" || gesture === "click") return { ...point, gesture } as const;
      if (gesture === "drag") return {
        ...point, gesture, toX: mouseNumber(args.toX, "toX"), toY: mouseNumber(args.toY, "toY"),
        steps: integer(args.steps, 8, 1, 32, "steps"),
      } as const;
      if (gesture === "scroll") {
        const deltaX = mouseNumber(args.deltaX === undefined ? 0 : args.deltaX, "deltaX", -10000, 10000);
        const deltaY = mouseNumber(args.deltaY, "deltaY", -10000, 10000);
        if (!deltaX && !deltaY) throw browserError("INVALID_ARGUMENT", "Expected a nonzero wheel delta");
        return { ...point, gesture, deltaX, deltaY } as const;
      }
      throw browserError("INVALID_ARGUMENT", "Expected a move, click, drag or scroll gesture");
    }
    case "hover": {
      const uid = optionalText(args.uid, "uid");
      if (!uid) throw browserError("INVALID_ARGUMENT", "hover requires uid");
      return { action: "hover" as const, uid };
    }
    case "press": {
      const raw = optionalText(args.key, "key");
      const key = raw && /^[A-Z]$/.test(raw) ? raw.toLowerCase() : raw;
      if (!key || !Object.hasOwn(KEYS, key)) throw browserError("INVALID_ARGUMENT", `Supported keys: ${Object.keys(KEYS).join(", ")}`);
      return {
        action: "press" as const, key, shift: boolean(args.shift, false, "shift"),
        ctrl: boolean(args.ctrl, false, "ctrl"), alt: boolean(args.alt, false, "alt"),
        meta: boolean(args.meta, false, "meta"), repeat: integer(args.repeat, 1, 1, 32, "repeat"),
      };
    }
    case "wait": {
      const selector = optionalText(args.selector, "selector"), text = optionalText(args.text, "text"), url = optionalText(args.url, "url");
      if (!selector && !text && !url) throw browserError("INVALID_ARGUMENT", "wait requires selector, text or exact URL");
      if (args.state !== undefined && args.state !== "visible" && args.state !== "hidden") throw browserError("INVALID_ARGUMENT", "state must be visible or hidden");
      if (args.state === "hidden" && !selector) throw browserError("INVALID_ARGUMENT", "hidden requires a selector");
      return { action: "wait" as const, selector, text, url, state: args.state ?? "visible", timeoutMs: integer(args.timeoutMs, 5000, 0, 15000, "timeoutMs") };
    }
    case "viewport": {
      if (boolean(args.reset, false, "reset")) return { action: "viewport" as const, reset: true as const };
      const width = integer(args.width, 0, 240, 3840, "width"), height = integer(args.height, 0, 240, 3840, "height");
      if (!width || !height) throw browserError("INVALID_ARGUMENT", "viewport requires width and height, or reset:true");
      const dpr = args.deviceScaleFactor ?? 1;
      if (typeof dpr !== "number" || !Number.isFinite(dpr) || dpr < 1 || dpr > 4) throw browserError("INVALID_ARGUMENT", "deviceScaleFactor must be between 1 and 4");
      const mobile = boolean(args.mobile, false, "mobile");
      return { action: "viewport" as const, reset: false as const, width, height, deviceScaleFactor: dpr, mobile, touch: boolean(args.touch, mobile, "touch") };
    }
    default: throw browserError("INVALID_ARGUMENT", "Unknown browser automation action");
  }
}

export type BrowserAutomation = ReturnType<typeof parseBrowserAutomation>;
type Viewport = Extract<BrowserAutomation, { action: "viewport"; reset: false }>;
export interface BrowserAutomationDriver {
  command(method: string, params?: Record<string, unknown>): Promise<unknown>;
  beforePress?(): void;
  attached(wc: WebContents): boolean;
  capabilities(wc: WebContents): Promise<{
    inputMode: string; pointer: boolean; keyboard: boolean; syntheticClick: boolean; syntheticPointer: boolean;
  }>;
  send(wc: WebContents, method: string, params: Record<string, unknown>): Promise<unknown>;
  hover(wc: WebContents, uid: string): Promise<unknown>;
  mouse(wc: WebContents, input: Extract<BrowserAutomation, { action: "mouse" }>, check: () => void): Promise<unknown>;
}

/** Per-debugger state; never changes the host window's bounds, focus or UA. */
export class BrowserAutomationController {
  private viewport: Viewport | null = null;
  private generation = 0;
  private pressing = false;
  private changingViewport = false;
  private viewportDirty = false;
  private viewportKnown = true;
  hasViewport(): boolean { return this.viewportDirty || this.changingViewport; }
  async clearViewport(send: BrowserAutomationDriver["command"]): Promise<void> {
    await send("Emulation.clearDeviceMetricsOverride");
    await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
  reset(): void { this.viewport = null; this.viewportDirty = false; this.viewportKnown = true; this.generation++; }

  async run(wc: WebContents, input: BrowserAutomation, driver: BrowserAutomationDriver): Promise<unknown> {
    const generation = this.generation;
    const check = () => {
      if (wc.isDestroyed() || !driver.attached(wc) || generation !== this.generation) throw browserError("UNAVAILABLE", "Browser automation target was closed or detached");
    };
    check();
    if (input.action === "capabilities") {
      const capabilities = await driver.capabilities(wc);
      check();
      return {
        ...capabilities, viewport: this.viewport, viewportKnown: this.viewportKnown, viewportEmulation: true,
        userAgentEmulation: false, waitConditions: ["selector", "text", "url"], keys: Object.keys(KEYS),
        modifiers: ["ctrl", "alt", "shift", "meta"], maxRepeat: 32, downloads: "direct-link-save-dialog",
      };
    }
    if (input.action === "mouse") return driver.mouse(wc, input, check);
    if (input.action === "hover") return driver.hover(wc, input.uid);
    if (input.action === "press") {
      if (this.pressing) throw browserError("BUSY", "A key sequence is already in progress");
      const { text, ...key } = KEYS[input.key];
      const modifiers = Number(input.alt) + 2 * Number(input.ctrl) + 4 * Number(input.meta) + 8 * Number(input.shift);
      const shifted = input.shift && input.key.length === 1
        ? (/[0-9]/.test(input.key) ? ")!@#$%^&*("[Number(input.key)] : input.key.toUpperCase())
        : input.key;
      const params = { ...key, key: shifted === "Space" ? " " : shifted, modifiers };
      const typed = text && !input.ctrl && !input.alt && !input.meta ? (input.key.length === 1 ? shifted : text) : undefined;
      this.pressing = true;
      try {
        for (let i = 0; i < input.repeat; i++) {
          check();
          driver.beforePress?.();
          await driver.send(wc, "Input.dispatchKeyEvent", { ...params, type: typed ? "keyDown" : "rawKeyDown",
            ...(typed ? { text: typed, unmodifiedText: text } : {}) });
          check();
          await driver.send(wc, "Input.dispatchKeyEvent", { ...params, type: "keyUp" });
        }
        return { dispatched: true, key: input.key, ...(input.repeat > 1 ? { repeat: input.repeat } : {}) };
      } finally {
        this.pressing = false;
      }
    }
    if (input.action === "viewport") {
      if (this.changingViewport) throw browserError("BUSY", "A viewport change is already in progress for this page");
      this.changingViewport = true;
      this.viewportDirty = true;
      const previous = this.viewport;
      const apply = async (viewport: Viewport | null) => {
        check();
        await driver.command(viewport ? "Emulation.setDeviceMetricsOverride" : "Emulation.clearDeviceMetricsOverride", viewport ? {
          width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor,
          mobile: viewport.mobile, screenWidth: viewport.width, screenHeight: viewport.height,
          dontSetVisibleSize: true,
        } : {});
        check();
        await driver.command("Emulation.setTouchEmulationEnabled", { enabled: viewport?.touch ?? false });
        check();
      };
      try { await apply(input.reset ? null : input); }
      catch (error) {
        check();
        try { await apply(previous); this.viewportDirty = previous !== null; }
        catch (rollbackError) {
          check();
          this.viewportKnown = false;
          throw browserError("VIEWPORT_FAILED", `Viewport change and restoration failed; reset the viewport before continuing: ${String(error)}; ${String(rollbackError)}`);
        }
        throw error;
      }
      finally { this.changingViewport = false; }
      this.viewport = input.reset ? null : input;
      this.viewportDirty = this.viewport !== null;
      this.viewportKnown = true;
      return { viewport: this.viewport, userAgentEmulated: false };
    }
    const started = Date.now(), deadline = started + input.timeoutMs;
    // Poll in the host: navigation cannot strand a timer in a destroyed document.
    // Each read is bounded; mutation is never retried.
    while (true) {
      check();
      const result = await driver.command("Runtime.evaluate", {
        expression: `(() => {
          const q = ${JSON.stringify(input)};
          const el = q.selector ? document.querySelector(q.selector) : null;
          const visible = el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
          const selectorMatches = !q.selector || (q.state === 'hidden' ? !visible : !!visible);
          const textMatches = !q.text || (el?.innerText ?? document.body?.innerText ?? '').includes(q.text);
          return { matched: selectorMatches && textMatches && (!q.url || location.href === q.url), url: location.href, readyState: document.readyState };
        })()`, returnByValue: true, timeout: Math.max(1, Math.min(1000, deadline - Date.now())),
      }) as { result?: { value?: { matched?: boolean; url?: string; readyState?: string } }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      check();
      if (result.exceptionDetails) throw browserError("WAIT_FAILED", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Wait condition evaluation failed");
      if (result.result?.value?.matched === true) return { ...result.result.value, elapsedMs: Date.now() - started };
      if (Date.now() >= deadline) throw browserError("WAIT_TIMEOUT", `Browser condition did not match within ${input.timeoutMs}ms`);
      await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())));
    }
  }
}
