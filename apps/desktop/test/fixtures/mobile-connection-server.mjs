import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, webcrypto } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

// Resolve the existing transport dependency; do not install anything or boot Electron.
const require = createRequire(new URL('../../../../packages/racp/package.json', import.meta.url));
const { WebSocketServer } = require('ws');
export const SUBPROTOCOL = 'asterdesk.racp.v1';
export const SESSION_ID = 'mobile-connection-session';
export const RELAY_PAIR_ID = 'isolated-relay-pair';
export const RELAY_STORAGE_KEY = 'asterdesk.relay.pair.v1';
export const RELAY_KEY_HEX = '8d3c5a792614e0f19b7d2c48a6e135f09c2b7d41e8a5630f7c1d9b2e4a6085f3';
const session = {
  id: SESSION_ID, title: 'Connection recovery fixture', status: 'idle', mode: 'agent',
  permissionMode: 'ask', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

/** In-memory RACP boundary only. No host, providers, files, credentials or external URLs. */
export class MobileConnectionServer {
  constructor(html, { relay = false } = {}) {
    this.html = html;
    this.relay = relay;
    this.port = 0;
    this.server = null;
    this.sockets = new Map();
    this.serial = 0;
    this.key = Buffer.from(RELAY_KEY_HEX, 'hex');
    this.reset();
  }
  reset() {
    assert.equal(this.sockets.size, 0, 'Close browser connections before resetting fixture');
    this.mode = 'ready';
    this.auth = [];
    this.upgrades = [];
    this.encryptedRequests = 0;
    this.encryptedResponses = 0;
    this.plaintextRequests = [];
    this.controls = [];
    this.closeCodes = [];
    this.revoked = false;
    this.calls = [];
    this.violations = [];
    this.items = [];
    this.holds = new Map();
    this.silentPing = false;
    this.epoch = (this.epoch || 0) + 1;
  }
  async start() {
    assert.equal(this.server, null);
    const wss = new WebSocketServer({ noServer: true, handleProtocols: protocols => this.relay ? false : protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false });
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Cache-Control', 'no-store');
      if (url.pathname === '/v1/device-session') {
        this.auth.push({ method: req.method, mode: this.mode, at: Date.now() });
        if (this.relay) { this.violations.push('Relay client must not request LAN device authentication'); res.writeHead(404); res.end(); return; }
        if (req.method !== 'GET') this.violations.push('Device authentication was not GET');
        if (this.mode === 'network') { req.socket.destroy(); return; }
        const status = this.mode === 'auth' ? 401 : this.mode === 'unavailable' ? 503 : 200;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status === 200 ? { authenticated: true } : { code: status === 401 ? 'DEVICE_AUTH_REQUIRED' : 'TEMPORARILY_UNAVAILABLE' }));
        return;
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(this.html);
      } else if (url.pathname === '/manifest.webmanifest') {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
        res.end('{"name":"Isolated recovery fixture","start_url":"/","display":"standalone"}');
      } else if (url.pathname === '/pair') {
        this.violations.push('Unexpected pairing request');
        res.writeHead(403); res.end();
      } else { res.writeHead(204); res.end(); }
    });
    server.on('upgrade', (req, socket, head) => {
      const relayPath = `/v1/pair/${RELAY_PAIR_ID}/ws`;
      const accepted = (this.relay ? req.url === relayPath : req.url === '/v1/racp/ws') && this.mode === 'ready';
      this.upgrades.push({ accepted, relay: this.relay });
      if (!accepted) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => {
        const peer = { id: ++this.serial, subscriptions: new Map(), initialized: false };
        if (this.relay) {
          this.controls.push({ type: 'peer.online' });
          ws.send(JSON.stringify({ relay: 'asterdesk-relay.v1', type: 'peer.online' }));
        }
        this.sockets.set(ws, peer);
        ws.on('close', code => { this.closeCodes.push(code); this.sockets.delete(ws); });
        ws.on('error', () => {}); // Deliberate network faults are asserted by the browser.
        ws.on('message', async bytes => {
          let message;
          try {
            const wire = bytes.toString();
            if (this.relay) {
              const envelope = JSON.parse(wire);
              assert.equal(envelope.relay, 'asterdesk.e2ee.v1', 'Relay requests must use the E2EE envelope');
              const iv = Buffer.from(envelope.iv.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
              const data = Buffer.from(envelope.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
              const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
              decipher.setAuthTag(data.subarray(-16));
              message = JSON.parse(Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString());
              this.encryptedRequests++;
              this.plaintextRequests.push({ wire, plaintext: JSON.stringify(message) });
            } else message = JSON.parse(wire);
            if (!message.method) return;
            this.calls.push({ peer: peer.id, method: message.method, params: message.params || {}, at: Date.now() });
            if (message.method === 'notifications/initialized') return;
            if (message.method === 'connection/ping' && this.silentPing) return;
            const hold = this.holds.get(message.method);
            if (hold) { hold.entered++; await hold.promise; }
            if (ws.readyState !== 1) return;
            const result = this.respond(peer, message.method, message.params || {});
            const response = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
            if (this.relay) {
              const iv = webcrypto.getRandomValues(new Uint8Array(12));
              const cipher = createCipheriv('aes-256-gcm', this.key, iv);
              const encrypted = Buffer.concat([cipher.update(response), cipher.final(), cipher.getAuthTag()]);
              ws.send(JSON.stringify({ relay: 'asterdesk.e2ee.v1', iv: Buffer.from(iv).toString('base64url'), data: encrypted.toString('base64url') }));
              this.encryptedResponses++;
            } else ws.send(response);
          } catch (error) {
            this.violations.push(error.message);
            if (ws.readyState === 1 && message?.id) {
              const response = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: error.message } });
              if (this.relay) {
                const iv = webcrypto.getRandomValues(new Uint8Array(12));
                const cipher = createCipheriv('aes-256-gcm', this.key, iv);
                const encrypted = Buffer.concat([cipher.update(response), cipher.final(), cipher.getAuthTag()]);
                ws.send(JSON.stringify({ relay: 'asterdesk.e2ee.v1', iv: Buffer.from(iv).toString('base64url'), data: encrypted.toString('base64url') }));
              } else ws.send(response);
            }
          }
        });
      });
    });
    this.server = server;
    this.wss = wss;
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(this.port, '127.0.0.1', resolve); });
      this.port = server.address().port;
    } catch (error) { this.server = null; wss.close(); throw error; }
  }
  respond(peer, method, params) {
    if (method === 'connection/initialize') {
      assert.equal(peer.initialized, false, 'Duplicate initialization on one socket');
      peer.initialized = true;
      return { protocolVersion: '1.0', server: { name: 'isolated-mobile-fixture', version: '1', hostId: 'fixture' }, principal: { roles: ['owner'] }, capabilities: { hostEvents: true, eventReplay: true, history: true, turnQueue: true } };
    }
    assert.ok(peer.initialized, 'RPC before initialization');
    if (method === 'connection/ping') return { ok: true, serverTime: new Date().toISOString() };
    if (method === 'session/context') {
      const revision = this.calls.filter(call => call.method === method).length;
      return {
        sessionId: SESSION_ID, branch: 'feat/mobile-' + revision, detached: false,
        files: { total: 1, partial: true, items: [{ path: 'src/mobile.ts', status: 'modified', additions: 8, deletions: 2 }] },
        todos: { done: 1, total: 2, items: [{ text: 'Build', status: 'completed' }, { text: 'Test', status: 'blocked' }] },
      };
    }
    if (method === 'session/list') return { sessions: [session], sidebar: { version: 1, pinned: [], projects: [], sessions: [SESSION_ID] } };
    if (method === 'project/list') return { projects: [] };
    if (method === 'model/list') return { models: [] };
    if (method === 'appearance/get') return { appearance: null };
    if (method === 'session/get') return { session };
    if (method === 'session/attach') return { session, replayComplete: true, snapshot: { items: this.items, activeItems: [], queuedTurns: [], hasMoreHistory: false, cursor: { epoch: `fixture-${this.epoch}`, sequence: this.items.length } } };
    if (method === 'session/history') return { items: this.items, hasMore: false };
    if (method === 'session/queue/list') return { entries: [] };
    if (method === 'events/subscribe') {
      const key = `${params.scope}:${params.sessionId || ''}`;
      // Replacements may briefly overlap; assert the durable invariant once settled.
      const id = `subscription-${++this.serial}`;
      peer.subscriptions.set(id, key);
      return { subscriptionId: id, cursor: { epoch: `fixture-${this.epoch}`, sequence: this.items.length } };
    }
    if (method === 'events/unsubscribe') { peer.subscriptions.delete(params.subscriptionId); return { ok: true }; }
    if (method === 'events/ack') return { ok: true };
    if (method === 'turn/start') {
      assert.equal(params.sessionId, SESSION_ID);
      const key = params.idempotencyKey || params.context?.requestId;
      assert.ok(key, 'Turn must carry an idempotency key');
      assert.equal(this.calls.filter(call => call.method === 'turn/start' && (call.params.idempotencyKey || call.params.context?.requestId) === key).length, 1, 'Turn replayed over transport');
      this.items.push({ id: params.input.messageId, role: 'user', content: params.input.text, status: 'complete', createdAt: new Date().toISOString() });
      return { accepted: true, queued: false, turnId: `fixture-turn-${this.items.length}` };
    }
    throw new Error(`Unsupported fixture RPC: ${method}`);
  }
  hold(method) {
    assert.equal(this.holds.has(method), false);
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    const entry = { entered: 0, promise, release: () => { this.holds.delete(method); release(); } };
    this.holds.set(method, entry);
    return entry;
  }
  cut() { for (const socket of this.sockets.keys()) socket.terminate(); }
  async stop() {
    if (!this.server) return;
    const server = this.server, wss = this.wss;
    this.server = null;
    for (const hold of this.holds.values()) hold.release();
    this.cut();
    await Promise.all([
      new Promise(resolve => wss.close(resolve)),
      new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }),
    ]);
    this.sockets.clear();
  }
  summary() {
    const methods = {};
    for (const call of this.calls) methods[call.method] = (methods[call.method] || 0) + 1;
    return { auth: this.auth.map(({ method, mode }) => ({ method, mode })), upgrades: this.upgrades, encryptedRequests: this.encryptedRequests, encryptedResponses: this.encryptedResponses, controls: this.controls, closeCodes: this.closeCodes, methods, sockets: this.sockets.size, subscriptions: [...this.sockets.values()].map(peer => [...peer.subscriptions.values()]), violations: this.violations };
  }
  revoke() {
    this.revoked = true;
    for (const ws of this.sockets.keys()) {
      if (ws.readyState === 1) {
        this.controls.push({ type: 'pair.revoked', closeCode: 1008 });
        ws.send(JSON.stringify({ relay: 'asterdesk-relay.v1', type: 'pair.revoked' }));
        ws.close(1008, 'pair revoked');
      }
    }
  }
  assertSettled({ selected = false, turns = 0 } = {}) {
    assert.deepEqual(this.violations, []);
    assert.equal(this.sockets.size, 1, 'Exactly one live browser socket');
    const subscriptions = [...this.sockets.values()][0].subscriptions;
    const expected = ['host:', ...(selected ? [`session:${SESSION_ID}`] : [])].sort();
    assert.deepEqual([...subscriptions.values()].sort(), expected, 'No missing, duplicate or stale live subscriptions');
    assert.equal(this.calls.filter(call => call.method === 'turn/start').length, turns, 'No accidental or replayed turns');
  }
}