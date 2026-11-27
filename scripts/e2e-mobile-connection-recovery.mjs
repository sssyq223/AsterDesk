#!/usr/bin/env node
/**
 * Isolated Edge/CDP mobile recovery regression. No Electron, real host, providers,
 * production cookies, credentials, or user profiles. All services bind loopback.
 *
 * Usage: node scripts/e2e-mobile-connection-recovery.mjs [--rounds 3]
 *        [--edge C:\\path\\msedge.exe] [--scenario exact-name] [--no-build] [--non-localhost]
 * --non-localhost requires an explicit LAN scenario and maps a reserved .test hostname to loopback.
 * Prerequisites: installed workspace dependencies and built shared/chat-ui assets.
 * By default compile remote-web into its real dist, then call mobileClientHtml.
 * Relay encryption and real iOS suspension are explicitly NOT covered here.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MobileConnectionServer, RELAY_PAIR_ID, RELAY_STORAGE_KEY, RELAY_KEY_HEX, SUBPROTOCOL } from '../apps/desktop/test/fixtures/mobile-connection-server.mjs';
import { edgeExecutable, startEdge, newPage } from '../apps/desktop/test/fixtures/mobile-connection-browser.mjs';
import { scenarios, safeSnapshot } from '../apps/desktop/test/fixtures/mobile-connection-scenarios.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const options = { rounds: 3, build: true };
for (let index = 2; index < process.argv.length; index++) {
  const argument = process.argv[index];
  if (argument === '--no-build') options.build = false;
  else if (argument === '--non-localhost') options.nonLocalhost = true;
  else if (['--rounds', '--edge', '--scenario'].includes(argument)) {
    const value = process.argv[++index];
    assert.ok(value && !value.startsWith('--'), `Missing value for ${argument}`);
    options[argument.slice(2)] = argument === '--rounds' ? Number(value) : value;
  } else throw new Error(`Unknown argument: ${argument}`);
}
assert.ok(Number.isInteger(options.rounds) && options.rounds >= 1 && options.rounds <= 100, '--rounds must be 1..100');
const selected = options.scenario ? scenarios.filter(scenario => scenario.name === options.scenario) : scenarios;
assert.ok(selected.length, 'Unknown --scenario; available: ' + scenarios.map(scenario => scenario.name).join(', '));
assert.ok(!options.nonLocalhost || (options.scenario && selected.every(scenario => !scenario.relay)), '--non-localhost requires an explicit LAN --scenario (Relay requires a secure origin)');
const started = Date.now();
const report = { coverage: 'LAN and encrypted Relay mock RACP over real HTTP/WebSocket and Edge CDP', rounds: options.rounds, results: [], skipped: ['Real iOS/WebKit suspension; lifecycle events here are synthetic Chromium events'] };
let directory, browser, fixture, page;
const log = entry => console.log(JSON.stringify({ elapsedMs: Date.now() - started, ...entry }));
const scrub = message => String(message).replace(/([?&](?:token|pair|key)=)[^\s&]+/gi, '$1[redacted]');
function revision(argument) {
  try { return execFileSync('git', ['rev-parse', argument], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return 'unavailable'; }
}
async function compile() {
  const require = createRequire(join(root, 'packages/remote-web/package.json'));
  const tsc = require.resolve('typescript/bin/tsc');
  await new Promise((resolveBuild, reject) => {
    const child = spawn(process.execPath, [tsc, '-p', 'packages/remote-web/tsconfig.json'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-8000); });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolveBuild() : reject(new Error(`remote-web compilation failed (${code}): ${output}`)));
  });
}

try {
  directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'mobile-connection-'));
  report.revision = revision('HEAD'); report.base = revision('8f2e25e0b');
  // rev-parse --abbrev-ref needs HEAD as an argument; avoid reading any git configuration.
  try { report.branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(); } catch { report.branch = 'unavailable'; }
  if (options.build) { await compile(); log({ phase: 'compiled-actual-remote-web-dist' }); }
  const dist = join(root, 'packages/remote-web/dist/mobile-client.js');
  report.bundleSha256 = createHash('sha256').update(await readFile(dist)).digest('hex');
  report.compiled = options.build;
  const { mobileClientHtml } = await import(pathToFileURL(dist).href);
  const htmlFor = mode => mobileClientHtml({ appVersion: 'connection-regression', subprotocol: SUBPROTOCOL, mode });
  browser = await startEdge(await edgeExecutable(options.edge), join(directory, 'edge-profile'), { nonLocalhost: Boolean(options.nonLocalhost) });
  log({ phase: 'isolated-browser-ready', revision: report.revision, base: report.base, branch: report.branch, bundleSha256: report.bundleSha256, rounds: options.rounds, skipped: report.skipped, relayIncluded: selected.some(scenario => scenario.relay) });
  for (let round = 1; round <= options.rounds; round++) {
    for (const scenario of selected) {
      const begin = Date.now();
      const result = { round, scenario: scenario.name, ok: false };
      try {
        fixture = new MobileConnectionServer(htmlFor(scenario.relay ? 'relay' : 'lan'), { relay: Boolean(scenario.relay) });
        fixture.mode = scenario.mode || 'ready'; await fixture.start();
        const relayPair = JSON.stringify({ pairId: RELAY_PAIR_ID, key: Buffer.from(RELAY_KEY_HEX, 'hex').toString('base64url') });
        const beforeLoadScript = scenario.relay ? `localStorage.setItem(${JSON.stringify(RELAY_STORAGE_KEY)},${JSON.stringify(relayPair)});` : '';
        const hostname = options.nonLocalhost ? 'asterdesk-lan.test' : '127.0.0.1';
        page = await newPage(browser, `http://${hostname}:${fixture.port}/`, { beforeLoadScript });
        const context = await page.evaluate('({ secure: isSecureContext, origin: location.origin })');
        result.context = context;
        assert.equal(context.secure, !options.nonLocalhost, 'Browser security context matches the requested test origin');
        const phase = async name => log({ round, scenario: scenario.name, phase: name, stageMs: Date.now() - begin, browser: safeSnapshot(await page.snapshot()), transport: fixture.summary() });
        await phase('html-ready');
        await scenario.run({ page, fixture, phase });
        assert.deepEqual(page.errors, [], 'No uncaught browser exceptions');
        assert.deepEqual(fixture.violations, [], 'Fixture protocol violations');
        result.ok = true;
      } catch (error) {
        result.error = scrub(error.stack || error.message);
        if (page) {
          try { result.browser = safeSnapshot(await page.snapshot()); } catch { result.browser = 'unavailable'; }
          result.pageErrors = page.errors.map(scrub);
        }
        result.transport = fixture.summary();
      } finally {
        if (page) { await page.close(); page = null; }
        await fixture.stop();
      }
      result.durationMs = Date.now() - begin;
      report.results.push(result);
      log(result);
    }
  }
  if (report.results.some(result => !result.ok)) process.exitCode = 1;
} catch (error) {
  report.fatal = scrub(error.stack || error.message); process.exitCode = 1; log({ fatal: report.fatal });
} finally {
  // Each cleanup remains reachable even when another owned resource fails to close.
  const cleanupErrors = [];
  for (const cleanup of [() => page?.close(), () => fixture?.stop(), () => browser?.stop(), () => directory && rm(join(directory, 'edge-profile'), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })]) {
    try { await cleanup(); } catch (error) { cleanupErrors.push(scrub(error.message)); }
  }
  if (cleanupErrors.length) { report.cleanupErrors = cleanupErrors; process.exitCode = 1; }
  report.durationMs = Date.now() - started;
  report.ok = !process.exitCode;
  if (directory) {
    const artifact = join(directory, 'report.json');
    await writeFile(artifact, JSON.stringify(report, null, 2));
    log({ phase: 'summary', ok: report.ok, passed: report.results.filter(result => result.ok).length, failed: report.results.filter(result => !result.ok).length, artifact, cleanupErrors });
  }
}