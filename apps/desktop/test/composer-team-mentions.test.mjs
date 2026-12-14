import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveElectronBinary } from '../../../scripts/e2e/boot.mjs';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));

test('composer routes leading mentions through the shared completion menu', {
  skip: process.platform === 'linux' && !process.env.DISPLAY, timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'composer-mentions-'));
  try {
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      plugins: [{ name: 'isolated-mention-host', enforce: 'pre', resolveId(source) {
        if (source.endsWith('/stores/app-store') || source.endsWith('/lib/api')) {
          return join(root, 'test/fixtures/composer-team-host.js').replaceAll('\\', '/');
        }
      }}],
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      build: { write: false, lib: { entry: join(root, 'test/fixtures/composer-team-mentions.jsx'), name: 'TeamMentions', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'"><body><div id="root"></div><script src="picker.js"></script>`);
    writeFileSync(join(dir, 'picker.js'), script);
    const main = join(dir, 'main.cjs');
    writeFileSync(main, `
      const { app, BrowserWindow } = require('electron');
      const { join } = require('node:path');
      app.setPath('userData', join(__dirname, 'profile'));
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, sandbox: true } });
        win.webContents.on('console-message', event => console.error(event.message));
        await win.loadFile(join(__dirname, 'test.html'));
        const result = await win.webContents.executeJavaScript('globalThis.mentionChecks');
        console.log('MENTIONS ' + result);
        app.quit();
      }).catch(error => {console.error(error); app.exit(1);});
    `);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = execFileSync(resolveElectronBinary().electronBinary, [main], {
      env, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    assert.match(result, /MENTIONS ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
