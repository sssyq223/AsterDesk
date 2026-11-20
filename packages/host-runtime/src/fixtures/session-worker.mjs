import { createInterface } from 'node:readline';
let configuration = {};
let notifications = [];
let blocked = false;
let prompts = 0;
let discovered = false;
let releaseId;
let configureId;
const pendingProxy = new Map();
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    const id = pendingProxy.get(msg.id);
    if (id) { pendingProxy.delete(msg.id); send({ id, result: msg }); }
    return;
  }
  if (msg.method === 'host.notification') {
    if (msg.params.method === 'test.finishRelease' && releaseId) {
      send({ id: releaseId, result: { released: true } }); releaseId = undefined;
    } else if (msg.params.method === 'test.finishConfigure' && configureId) {
      send({ id: configureId, result: { ok: true } }); configureId = undefined;
    } else notifications.push(msg.params);
    return;
  }
  const p = msg.params ?? {};
  switch (msg.method) {
    case 'sidecar.configure':
      configuration = { ...configuration, ...p };
      if (configuration.failInit) { send({ id: msg.id, error: { code: -32000, message: 'init refused' } }); return; }
      if (p.holdConfigure) {
        configureId = msg.id;
        send({ method: 'test.configuring', params: {} }); return;
      }
      break;
    case 'test.hang': send({ method: 'test.pending', params: { sessionId: p.sessionId } }); return;
    case 'test.crash': process.stderr.write('fixture crash\n'); process.exit(23);
    case 'test.proxy': {
      const id = 'proxy-' + msg.id;
      pendingProxy.set(id, msg.id);
      send({ id, method: 'host.proxy', params: p.request });
      return;
    }
    case 'test.notify': send({ method: 'agent.event', params: p.envelope }); break;
    case 'test.block': blocked = p.blocked; break;
    case 'native.session.list': discovered = true; break;
    case 'agent.prompt':
      if (p.sessionId?.startsWith('native-pi:') && !discovered) {
        send({ id: msg.id, error: { code: -32000, message: 'native index missing' } }); return;
      }
      prompts++;
      break;
    case 'sidecar.releaseIdleSession':
      if (configuration.holdRelease) {
        releaseId = msg.id;
        send({ method: 'test.releasing', params: { sessionId: p.sessionId } }); return;
      }
      send({ id: msg.id, result: { released: !blocked } }); return;
  }
  send({ id: msg.id, result: { pid: process.pid, configuration, notifications, prompts, discovered } });
});
