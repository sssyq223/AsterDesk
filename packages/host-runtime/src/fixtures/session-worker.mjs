import { createInterface } from 'node:readline';
let configuration = {};
let notifications = [];
let blocked = false;
let runningSubagents = 0;
let reports = [];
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
    case 'test.notify': send({ method: p.method ?? 'agent.event', params: p.envelope }); break;
    case 'test.subagents': {
      runningSubagents = p.runningSubagents;
      reports = p.reports ?? [];
      const params = { sessionId: p.sessionId, runningSubagents, pendingSubagentReports: reports.length };
      send({ method: 'subagent.status', params });
      if (reports.length) send({ method: 'subagent.deliveriesReady', params: { sessionId: p.sessionId } });
      break;
    }
    case 'agent.getStatus':
      send({ id: msg.id, result: { status: { sessionId: p.sessionId, isRunning: false, runningSubagents, pendingSubagentReports: reports.length } } }); return;
    case 'agent.pendingSubagentReports':
      send({ id: msg.id, result: { ready: reports.length > 0, token: reports[0]?.delegationId ?? '' } }); return;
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
      send({ id: msg.id, result: { released: !blocked && !runningSubagents && !reports.length } }); return;
  }
  send({ id: msg.id, result: { pid: process.pid, configuration, notifications, prompts, discovered } });
});
