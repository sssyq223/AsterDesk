import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadStylesSync } from "./helpers/styles.mjs";
import { edgeExecutable, startEdge, newPage, until } from "./fixtures/mobile-connection-browser.mjs";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(new URL("../../../packages/remote-web/package.json", import.meta.url));
const { build } = require("esbuild");

test("pairing card stays compact, wraps in narrow containers and copies the full invitation", { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-pairing-card-"));
  const artifacts = process.env.ASTERDESK_TEST_ARTIFACTS;
  if (artifacts) await mkdir(artifacts, { recursive: true });
  let browser, page;
  try {
    await build({ stdin: { resolveDir: desktop, loader: "tsx", contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {createInstance} from 'i18next';
      import {I18nextProvider} from 'react-i18next';
      import catalog from '../../packages/i18n/src/locales/zh-CN/index.ts';
      import en from '../../packages/i18n/src/locales/en/index.ts';
      import {RemotePairingCard} from './src/components/settings/RemotePairingCard.tsx';
      import QRCode from 'qrcode';
      const i18n=createInstance();
      const url='http://192.0.2.1:18765/?pair=fixture-'+ 'x'.repeat(120);
      await i18n.init({lng:'zh-CN',interpolation:{escapeValue:false},resources:{'zh-CN':{translation:catalog},en:{translation:en}}});
      const qr=await QRCode.toDataURL(url,{width:260,margin:2});
      window.fixtureLanguage=language=>i18n.changeLanguage(language);
      createRoot(document.querySelector('#root')).render(<I18nextProvider i18n={i18n}>
        <RemotePairingCard url={url} qr={qr} code="123456" codeExpiresAt="2026-12-07T06:00:00Z"
          copied={false} onCopy={value=>{document.querySelector('#copied').textContent=value}} />
      </I18nextProvider>);
    ` }, bundle: true, format: "esm", jsx: "automatic", outfile: join(directory, "fixture.js") });
    const styles = loadStylesSync().replace(/@theme\s*\{/g, ":root {");
    await writeFile(join(directory, "index.html"), `<!doctype html><html data-theme="light"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}
      body{margin:0;padding:16px;display:block;overflow:auto;font-family:system-ui,sans-serif}#root{width:100%;max-width:1000px}</style>
      <div id="root"></div><output id="copied" hidden></output><output id="settingsState" hidden></output>
      <script type="module" src="./fixture.js"></script></html>`);
    // A loopback server also exercises browser modules without file-origin exceptions.
    const { createServer } = await import("node:http");
    const { readFile } = await import("node:fs/promises");
    const server = createServer(async (req, res) => {
      const script = req.url === "/fixture.js";
      res.setHeader("Content-Type", script ? "text/javascript" : "text/html");
      res.end(await readFile(join(directory, script ? "fixture.js" : "index.html")));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      browser = await startEdge(await edgeExecutable(), join(directory, "profile"));
      page = await newPage(browser, `http://127.0.0.1:${server.address().port}/`);
      await until(() => page.evaluate("Boolean(document.querySelector('.settings-devices-qr'))"), "pairing card render");
      for (const width of [1100, 760, 390, 320]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height: 760, deviceScaleFactor: 1, mobile: false });
        for (const language of ["zh-CN", "en"]) {
          await page.evaluate(`fixtureLanguage(${JSON.stringify(language)})`);
          for (const theme of ["light", "dark"]) {
            await page.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
            const box = await page.evaluate(`(()=>{
              const card=document.querySelector('.settings-devices-qr-card'),qr=card.querySelector('img'),button=card.querySelector('button');
              const c=card.getBoundingClientRect(),q=qr.getBoundingClientRect(),b=button.getBoundingClientRect();
              return {height:c.height,overflow:card.scrollWidth>card.clientWidth,qrWidth:q.width,
                buttonVisible:b.left>=c.left&&b.right<=c.right&&b.bottom<=c.bottom,
                pageOverflow:document.documentElement.scrollWidth>innerWidth};
            })()`);
            assert.ok(!box.overflow && !box.pageOverflow && box.buttonVisible, `${width}/${language}/${theme}: ${JSON.stringify(box)}`);
            assert.ok(box.qrWidth >= 176, "QR remains large enough to scan");
            if (width >= 760) assert.ok(box.height <= 260, `wide pairing card wastes height: ${box.height}`);
            if (artifacts && language === "zh-CN" && theme === "light") {
              const { data } = await page.send("Page.captureScreenshot", { format: "png" });
              await writeFile(join(artifacts, `pairing-card-${width}.png`), Buffer.from(data, "base64"));
              console.log(`Pairing card ${width}px: ${Math.round(box.height)}px high`);
            }
          }
        }
        await page.evaluate("document.querySelector('.settings-devices-url button').click()");
        assert.equal(await page.evaluate("document.querySelector('#copied').textContent"), "http://192.0.2.1:18765/?pair=fixture-" + "x".repeat(120));
      }
      assert.deepEqual(page.errors, []);
    } finally {
      await page?.close(); await browser?.stop();
      await new Promise(resolve => server.close(resolve));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
