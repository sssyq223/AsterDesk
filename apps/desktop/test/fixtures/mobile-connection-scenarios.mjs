import assert from 'node:assert/strict';
import { until, delay } from './mobile-connection-browser.mjs';
import { RELAY_PAIR_ID, RELAY_STORAGE_KEY, RELAY_KEY_HEX, SESSION_ID } from './mobile-connection-server.mjs';

const quote = JSON.stringify;
export function safeSnapshot(snapshot) {
  const { draft, ...safe } = snapshot;
  return { ...safe, draftLength: draft.length };
}
async function click(page, selector) {
  let previous;
  const position = await until(async () => {
    const point = await page.evaluate(`(() => {
      const element=document.querySelector(${quote(selector)});
      if(!element || element.disabled || element.hidden) return null;
      element.scrollIntoView({block:'nearest'});
      const rect=element.getBoundingClientRect();
      if(!rect.width || !rect.height) return null;
      const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
      const hit=document.elementFromPoint(x,y);
      return hit && element.contains(hit) ? {x,y} : null;
    })()`);
    const stable = point && previous && Math.abs(point.x-previous.x)<0.5 && Math.abs(point.y-previous.y)<0.5;
    previous = point;
    return stable ? point : false;
  }, `visible, unobstructed, stable DOM target: ${selector}`);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...position });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...position });
}
async function typeDraft(page, text) {
  await click(page, '#prompt');
  await page.evaluate(`document.querySelector('#prompt').select()`);
  await page.send('Input.insertText', { text });
  assert.equal((await page.snapshot()).draft, text);
}
function noFalsePairing(snapshot) {
  assert.equal(snapshot.pairOpen, false, 'A transport failure must not open pairing');
  assert.ok(!snapshot.trace.some(entry => /配对/.test(entry.state) || entry.pair), 'A transport failure must never be labelled unpaired, even transiently');
}
async function ready(page, fixture, selected = false, turns = 0) {
  await until(async () => {
    const state = await page.snapshot();
    return state.connected;
  }, 'connected DOM and settled recovery', 30_000);
  noFalsePairing(await page.snapshot());
  fixture.assertSettled({ selected, turns });
}
async function disconnected(page) {
  await until(async () => {
    const state = await page.snapshot();
    return !state.connected && state.retry && !state.retry.hidden && !state.retry.disabled;
  }, 'visible manual retry after transient failure');
  noFalsePairing(await page.snapshot());
}
async function view(page, name) {
  const state = await page.snapshot();
  if (state.view === name) return;
  if (state.view === 'chat') await click(page, '#openSessions');
  if (name === 'settings') await click(page, '#tabbar [data-goto="settings"]');
  else if ((await page.snapshot()).view === 'settings') await click(page, '#tabbar [data-goto="list"]');
  await until(async () => (await page.snapshot()).view === name, 'DOM navigation to ' + name);
}
async function openSession(page) {
  await view(page, 'list');
  const selector = `[data-session-id="${SESSION_ID}"]`;
  await until(() => page.evaluate(`Boolean(document.querySelector(${quote(selector)}))`), 'fixture session row');
  await click(page, selector);
  await until(() => page.evaluate(`!document.querySelector('#composer').hidden && document.body.dataset.view==='chat'`), 'selected chat composer');
}
async function submitOnce(page, fixture) {
  await openSession(page);
  await typeDraft(page, 'Owned fixture prompt; never run a model.');
  await click(page, '#send');
  await until(() => fixture.calls.filter(call => call.method === 'turn/start').length === 1, 'one admitted turn');
  await until(() => page.evaluate(`document.querySelector('#prompt').value===''`), 'sent draft cleared');
  fixture.assertSettled({ selected: true, turns: 1 });
}
async function pulse(page) {
  // Synthetic Chromium lifecycle events, NOT an iOS/WebKit suspension test.
  await page.evaluate(`window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('pageshow')); document.dispatchEvent(new Event('visibilitychange'));`);
}
async function observe(page, duration, check) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) { check(await page.snapshot()); await delay(100); }
}

export const scenarios = [
  ...[false, true].map(relay => ({
    name: relay ? 'session-context-relay' : 'session-context-lan', relay,
    async run({ page, fixture, phase }) {
      await ready(page, fixture);
      await openSession(page);
      const content = () => page.evaluate("document.querySelector('#sessionContextBody').textContent");
      const waitForBranch = revision => until(async () => (await content()).includes('feat/mobile-' + revision), 'context branch ' + revision);
      await click(page, '#openSessionContext');
      await waitForBranch(1);
      const initial = await content();
      for (const label of ['src/mobile.ts', '仅显示近期记录', '1 / 2', '受阻']) assert.ok(initial.includes(label), label);
      assert.ok(await page.evaluate("document.querySelector('#sessionContext').open && document.documentElement.scrollWidth <= innerWidth"));
      await click(page, '#refreshSessionContext');
      await waitForBranch(2);
      await click(page, '#closeSessionContext');
      await until(async () => !(await content()), 'closed context cleared');
      await click(page, '#openSessionContext');
      await waitForBranch(3);
      await phase('context-refreshed');
      const start = fixture.upgrades.length;
      fixture.cut();
      await until(async () => !(await content()), 'disconnected context cleared');
      await until(() => fixture.upgrades.length > start, 'context reconnect', 15_000);
      await ready(page, fixture, true);
      assert.equal(await content(), '');
      assert.deepEqual(fixture.calls.filter(call => call.method === 'session/context').map(call => call.params),
        Array.from({ length: 3 }, () => ({ sessionId: SESSION_ID })));
      if (relay) assert.deepEqual(fixture.auth, []);
      await phase('context-cleared');
    },
  })),
  {
    name: 'initial-503-automatic-recovery', mode: 'unavailable',
    async run({ page, fixture, phase }) {
      await until(() => fixture.auth.length > 0, 'initial GET authentication');
      await disconnected(page);
      await phase('html-loaded-with-auth-and-ws-unavailable');
      fixture.mode = 'ready';
      await ready(page, fixture);
      await phase('automatic-retry-connected');
    },
  },
  {
    name: 'initial-websocket-503-automatic-recovery', mode: 'ws-unavailable',
    async run({ page, fixture, phase }) {
      await until(() => fixture.upgrades.some(upgrade => !upgrade.accepted), 'real WebSocket upgrade rejected with 503');
      await disconnected(page);
      assert.ok(fixture.auth.every(request => request.mode === 'ws-unavailable'));
      await phase('authenticated-but-websocket-unavailable');
      fixture.mode = 'ready';
      await ready(page, fixture);
      await phase('websocket-retry-connected');
    },
  },
  {
    name: 'initial-network-failure-manual-retry', mode: 'network',
    async run({ page, fixture, phase }) {
      await until(() => fixture.auth.length > 0, 'failed GET authentication network request');
      await disconnected(page);
      await view(page, 'settings');
      await phase('network-failure-not-auth-failure');
      fixture.mode = 'ready';
      await click(page, '#settingsRetry');
      await ready(page, fixture);
      assert.equal((await page.snapshot()).view, 'settings');
      await phase('manual-retry-connected');
    },
  },
  {
    name: 'explicit-401-blocks-until-reload', mode: 'auth',
    async run({ page, fixture, phase }) {
      await until(async () => /配对/.test((await page.snapshot()).state), '401 authentication-required DOM');
      assert.ok(fixture.auth.length > 0, 'Client must check GET /v1/device-session');
      const attempts = fixture.auth.length;
      await pulse(page);
      // Negative assertion window exceeds the shortest automatic retry delay.
      await observe(page, 2000, state => assert.equal(state.connected, false));
      assert.equal(fixture.auth.length, attempts, '401 must block automatic retries and event storms');
      assert.equal(fixture.sockets.size, 0, '401 must not open an authenticated transport');
      await phase('401-stays-auth-required');
      fixture.mode = 'ready';
      await page.reload();
      await until(async () => (await page.snapshot()).connected, 'reload checks authentication again');
      fixture.assertSettled();
      assert.equal((await page.snapshot()).interfaces.connect, 'function', 'CDP can access actual lexical globals after reload');
      await phase('reload-rechecks-device-session');
    },
  },
  {
    name: 'offline-online-view-and-draft',
    async run({ page, fixture, phase }) {
      await ready(page, fixture); await submitOnce(page, fixture);
      const draft = 'Offline draft remains owned by the selected session.';
      await typeDraft(page, draft);
      await page.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      fixture.cut();
      await page.evaluate(`window.dispatchEvent(new Event('offline'))`);
      await until(async () => !(await page.snapshot()).connected, 'offline status');
      await view(page, 'settings');
      await phase('offline-settings-preserve-draft');
      await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await pulse(page);
      await ready(page, fixture, true, 1);
      assert.equal((await page.snapshot()).view, 'settings', 'Recovery must not steal the selected view');
      await openSession(page);
      assert.equal((await page.snapshot()).draft, draft, 'Recovery must not overwrite unsent input');
      fixture.assertSettled({ selected: true, turns: 1 });
      await phase('online-restored-without-replaying-turn');
    },
  },
  {
    name: 'half-open-ping-timeout',
    async run({ page, fixture, phase }) {
      await ready(page, fixture); await submitOnce(page, fixture);
      fixture.silentPing = true;
      const peers = new Set([...fixture.sockets.values()].map(peer => peer.id));
      const start = Date.now();
      await pulse(page);
      await until(() => fixture.calls.some(call => call.method === 'connection/ping'), 'real RACP ping on synthetic resume');
      await phase('socket-open-but-ping-response-blackholed');
      await until(() => ![...fixture.sockets.values()].some(peer => peers.has(peer.id)), 'client closes half-open socket after ping deadline', 20_000);
      assert.ok(Date.now() - start >= 1000, 'Half-open probe must actually wait for its deadline');
      fixture.silentPing = false;
      await ready(page, fixture, true, 1);
      await phase('ping-timeout-recovered');
    },
  },
  {
    name: 'same-address-server-restart',
    async run({ page, fixture, phase }) {
      await ready(page, fixture); await submitOnce(page, fixture);
      const draft = 'Draft survives a listener restart.';
      await typeDraft(page, draft);
      const port = fixture.port;
      await fixture.stop();
      await disconnected(page);
      await phase('actual-listener-stopped');
      await fixture.start();
      assert.equal(fixture.port, port, 'Must restart at the exact same address');
      await ready(page, fixture, true, 1);
      assert.equal((await page.snapshot()).draft, draft);
      await phase('listener-restarted-and-session-restored');
    },
  },
  {
    name: 'input-and-navigation-during-inflight-recovery',
    async run({ page, fixture, phase }) {
      await ready(page, fixture); await submitOnce(page, fixture);
      await typeDraft(page, 'Draft before recovery.');
      const hold = fixture.hold('session/attach');
      try {
        fixture.cut();
        await until(() => hold.entered > 0, 'recovery attach deliberately pending', 30_000);
        const draft = 'New input entered while recovery is awaiting its snapshot.';
        await typeDraft(page, draft);
        await view(page, 'settings');
        await phase('user-navigated-while-attach-pending');
        hold.release();
        await ready(page, fixture, true, 1);
        assert.equal((await page.snapshot()).view, 'settings', 'Late recovery cannot steal navigation');
        await openSession(page);
        assert.equal((await page.snapshot()).draft, draft, 'Late snapshot cannot overwrite newer draft');
        fixture.assertSettled({ selected: true, turns: 1 });
        await phase('late-snapshot-preserved-user-intent');
      } finally { hold.release(); }
    },
  },
  {
    name: 'reload-and-coalesced-resume-events',
    async run({ page, fixture, phase }) {
      await ready(page, fixture);
      await page.reload();
      await ready(page, fixture);
      const globals = (await page.snapshot()).interfaces;
      assert.equal(globals.connect, 'function');
      // Exercise public events, not the unfinished implementation of connectionControl.
      await pulse(page);
      await ready(page, fixture);
      await observe(page, 1000, noFalsePairing);
      fixture.assertSettled();
      await phase('reload-globals-and-event-storm-settled');
    },
  },
  {
    name: 'encrypted-relay-recovery-and-revocation',
    relay: true,
    async run({ page, fixture, phase }) {
      await ready(page, fixture);
      assert.deepEqual(fixture.auth, [], 'Relay must never GET /v1/device-session');
      assert.ok(fixture.controls.some(control => control.type === 'peer.online'), 'Relay peer.online must arrive before initialize');
      assert.equal(fixture.calls.filter(call => call.method === 'connection/initialize').length, 1, 'Relay initializes once after peer.online');
      assert.ok(fixture.encryptedRequests >= 2, 'Initialize and initialized notification are encrypted requests');
      assert.ok(fixture.encryptedResponses >= 1, 'Initialize response is encrypted');
      assert.ok(fixture.plaintextRequests.some(request => request.plaintext.includes('connection/initialize')));
      for (const request of fixture.plaintextRequests) {
        assert.ok(request.wire.includes('asterdesk.e2ee.v1'));
        assert.ok(!request.wire.includes('connection/initialize') && !request.wire.includes('notifications/initialized'), 'RACP method must not appear in relay wire plaintext');
      }
      await phase('relay-online-encrypted-initialize');

      const firstPeer = [...fixture.sockets.values()][0].id;
      const startUpgrades = fixture.upgrades.length;
      fixture.cut();
      await until(() => ![...fixture.sockets.values()].some(peer => peer.id === firstPeer), 'relay transport drop');
      await until(() => fixture.upgrades.length > startUpgrades, 'relay reconnect upgrade', 15_000);
      await ready(page, fixture);
      assert.deepEqual(fixture.auth, [], 'Relay recovery must not use LAN device-session');
      assert.ok(fixture.encryptedRequests >= 4 && fixture.encryptedResponses >= 2, 'Reconnect performs encrypted RACP initialization');
      assert.equal(fixture.calls.filter(call => call.method === 'connection/initialize').length, 2, 'Recovered Relay connection initializes once');
      assert.ok(fixture.upgrades.every(upgrade => upgrade.accepted && upgrade.relay), 'Every connection uses the Relay WebSocket route');
      await phase('relay-normal-disconnect-recovered');

      const upgradesBeforeRevoke = fixture.upgrades.length;
      fixture.revoke();
      await until(async () => {
        const state = await page.snapshot();
        return !state.connected && state.control?.blocked === true && /配对/.test(state.state);
      }, 'pair.revoked blocks Relay reconnection');
      await until(() => fixture.closeCodes.length >= 2, 'both Relay sockets closed');
      assert.deepEqual(fixture.controls, [
        { type: 'peer.online' }, { type: 'peer.online' },
        { type: 'pair.revoked', closeCode: 1008 },
      ]);
      assert.equal(fixture.sockets.size, 0);
      assert.deepEqual(fixture.auth, [], 'Revoked Relay must not fall back to LAN authentication');
      await observe(page, 3000, state => {
        assert.equal(state.connected, false);
        assert.equal(state.control?.blocked, true);
      });
      assert.equal(fixture.upgrades.length, upgradesBeforeRevoke, 'Revocation close 1008 must not trigger automatic reconnect');
      assert.equal(fixture.auth.length, 0);
      await phase('relay-revoked-1008-remains-blocked');
    },
  },
];