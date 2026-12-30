import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectCdp, edgeExecutable, startEdge } from "../fixtures/mobile-connection-browser.mjs";

/** A temporary-profile Chromium page, independent of Electron and user browser state. */
export async function launchIsolatedBrowser(directory) {
  const explicit = process.env.ASTERDESK_TEST_BROWSER;
  let executable;
  try {
    executable = await edgeExecutable(explicit);
  } catch (error) {
    throw new Error(`Test browser missing: ${explicit ?? "installed Chrome/Chromium"}; set ASTERDESK_TEST_BROWSER to an installed browser`, { cause: error });
  }
  const browser = await startEdge(executable, join(directory, "profile"));
  let page;
  const close = async () => {
    page?.close();
    await browser.stop();
  };
  try {
    const targets = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json();
    const target = targets.find(row => row.type === "page" && row.url === "about:blank");
    if (!target) throw new Error("Isolated browser did not open a blank page");
    page = await connectCdp(target.webSocketDebuggerUrl);
    const { send } = page;
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1500, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    const evaluate = async (fn, arg) => {
      const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
      const result = await send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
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
        send,
        getByRole: (role, options = {}) => locate({ role, name: options.name }),
        getByText: (text) => locate({ text }),
        getByLabel: (label) => locate({ label }),
        getByTestId: (testId) => locate({ testId }),
        on: (event, callback) => {
          if (event === "pageerror")
            page.on((message) => {
              if (message.method === "Runtime.exceptionThrown")
                callback(new Error(message.params.exceptionDetails.exception?.description));
            });
        },
        goto: async (url) => {
          await send("Page.navigate", { url });
        },
      }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
