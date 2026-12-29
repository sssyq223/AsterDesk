import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require(require.resolve("ws", { paths: [require.resolve("vite")] }));

/** A temporary-profile Edge page, independent of Electron and user browser state. */
export async function launchIsolatedBrowser(directory) {
  const executable =
    process.env.ASTERDESK_TEST_BROWSER ??
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  if (!existsSync(executable)) throw new Error(`Test browser missing: ${executable}`);
  const profile = join(directory, "profile");
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
      "--window-size=1500,900",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  child.stderr.resume();
  let socket;
  let sessionId;
  const pending = new Map();
  let sequence = 0;
  try {
    let endpoint;
    for (let attempt = 0; attempt < 200 && !endpoint; attempt++) {
      try {
        const [port, path] = readFileSync(join(profile, "DevToolsActivePort"), "utf8")
          .trim()
          .split(/\r?\n/);
        endpoint = `ws://127.0.0.1:${port}${path}`;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (!endpoint) await delay(50);
    }
    if (!endpoint) throw new Error("Isolated browser did not publish debugging port");
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.on("message", (raw) => {
      const result = JSON.parse(raw);
      if (!result.id) return;
      const waiter = pending.get(result.id);
      if (!waiter) return;
      pending.delete(result.id);
      if (result.error) waiter.reject(new Error(JSON.stringify(result.error)));
      else waiter.resolve(result.result);
    });
    const send = (method, params = {}, session) =>
      new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("CDP timeout: " + method));
        }, 10000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(
          JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }),
        );
      });
    const { targetInfos } = await send("Target.getTargets");
    const target = targetInfos.find((row) => row.type === "page");
    ({ sessionId } = await send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    }));
    await send("Runtime.enable", {}, sessionId);
    await send("Page.enable", {}, sessionId);
    const evaluate = async (fn, arg) => {
      const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
      const result = await send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        sessionId,
      );
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails),
        );
      return result.result.value;
    };
    const waitForFunction = async (fn, arg) => {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(fn, arg)) return;
        await delay(25);
      }
      throw new Error("Timed out: " + fn.toString());
    };
    const locate = (selector) => {
      const query = typeof selector === "string" ? { css: selector } : selector;
      const operation = async (action, value) =>
        evaluate(
          ({ query, action, value }) => {
            let nodes = [...document.querySelectorAll(query.css || "*")];
            if (query.testId)
              nodes = nodes.filter((node) => node.getAttribute("data-testid") === query.testId);
            if (query.role)
              nodes = nodes.filter(
                (node) =>
                  node.getAttribute("role") === query.role ||
                  (query.role === "button" && node.tagName === "BUTTON") ||
                  (query.role === "complementary" && node.tagName === "ASIDE"),
              );
            if (query.label)
              nodes = nodes.filter((node) => node.getAttribute("aria-label") === query.label);
            if (query.text)
              nodes = nodes.filter(
                (node) =>
                  node.textContent.includes(query.text) &&
                  ![...node.children].some((child) => child.textContent.includes(query.text)),
              );
            if (query.name)
              nodes = nodes.filter(
                (node) =>
                  (node.getAttribute("aria-label") || node.textContent).trim() === query.name,
              );
            if (action === "count") return nodes.length;
            const node = nodes[0];
            if (!node) {
              if (action === "present") return false;
              throw new Error("No match: " + JSON.stringify(query));
            }
            if (action === "present") return true;
            if (action === "text") return node.textContent;
            if (action === "click") {
              node.click();
              return;
            }
            if (action === "fill") {
              const prototype =
                node.tagName === "TEXTAREA"
                  ? HTMLTextAreaElement.prototype
                  : HTMLInputElement.prototype;
              Object.getOwnPropertyDescriptor(prototype, "value").set.call(node, value);
              node.dispatchEvent(new Event("input", { bubbles: true }));
              return;
            }
            if (action === "select") {
              const option = [...node.options].find((row) => row.text === value.label);
              if (!option) throw new Error("Missing option: " + value.label);
              node.value = option.value;
              node.dispatchEvent(new Event("change", { bubbles: true }));
              return;
            }
          },
          { query, action, value },
        );
      return {
        count: () => operation("count"),
        textContent: () => operation("text"),
        click: () => operation("click"),
        fill: (value) => operation("fill", value),
        selectOption: (value) => operation("select", value),
        waitFor: async () => {
          for (let i = 0; i < 200; i++) {
            if (await operation("present")) return;
            await delay(25);
          }
          throw new Error("Missing: " + JSON.stringify(query));
        },
      };
    };
    return {
      newPage: async () => ({
        evaluate,
        waitForFunction,
        locator: locate,
        send: (method, params) => send(method, params, sessionId),
        getByRole: (role, options = {}) => locate({ role, name: options.name }),
        getByText: (text) => locate({ text }),
        getByLabel: (label) => locate({ label }),
        getByTestId: (testId) => locate({ testId }),
        on: (event, callback) => {
          if (event === "pageerror")
            socket.on("message", (raw) => {
              const message = JSON.parse(raw);
              if (message.method === "Runtime.exceptionThrown")
                callback(new Error(message.params.exceptionDetails.exception?.description));
            });
        },
        goto: async (url) => {
          await send("Page.navigate", { url }, sessionId);
        },
      }),
      close: async () => {
        try {
          await send("Browser.close");
        } catch {}
        socket.close();
        if (child.exitCode === null)
          await Promise.race([
            new Promise((resolve) => child.once("exit", resolve)),
            delay(3000).then(() => {
              if (child.exitCode === null) child.kill();
            }),
          ]);
      },
    };
  } catch (error) {
    socket?.close();
    child.kill();
    throw error;
  }
}
