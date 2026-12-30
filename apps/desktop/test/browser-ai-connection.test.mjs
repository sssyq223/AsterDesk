import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
function load(file, imports = {}) {
 const js = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const module={exports:{}}; new Function('require','module','exports',js)(name=>imports[name]??{},module,module.exports);return module.exports;
}
const automation=load('../electron/main/browser-automation.ts');
const accent=load('../electron/main/agent-accent.ts', {'../../src/lib/appearance-colors.ts':load('../src/lib/appearance-colors.ts')});
const cursor=load('../electron/main/agent-cursor.ts', {'../../../../plugins/computer-use/cursor-style.json':{default:JSON.parse(readFileSync(new URL('../../../plugins/computer-use/cursor-style.json',import.meta.url),'utf8'))}});
const connection=load('../electron/main/browser-cdp-connection.ts');
const {BrowserCdp}=load('../electron/main/browser-cdp.ts', {'./browser-cdp-connection':connection,'./browser-pointer-travel':load('../electron/main/browser-pointer-travel.ts'),'./browser-automation':automation,'./agent-accent':accent,'./agent-cursor':cursor});
function guest(id){const wc=new EventEmitter();let attached=false;const dbg=new EventEmitter();dbg.isAttached=()=>attached;dbg.attach=()=>{attached=true;};dbg.detach=()=>{attached=false;dbg.emit('detach');};dbg.sendCommand=async()=>({});Object.assign(wc,{id,debugger:dbg,isDestroyed:()=>false,getURL:()=>`https://test/${id}`,getTitle:()=>String(id),isLoading:()=>false,isCurrentlyAudible:()=>false,navigationHistory:{canGoBack:()=>false,canGoForward:()=>false}});return wc;}
test('AI activity clears while the reusable debugger remains attached',async()=>{
 const events=[],cdp=new BrowserCdp((wc,on)=>events.push([wc.id,on]));const a=guest(1),b=guest(2);
 await cdp.attach(a);await cdp.attach(a);assert.deepEqual(events,[],'an idle connection is not agent activity');
 cdp.setAgentActive(a,true);cdp.setAgentActive(a,true);assert.deepEqual(events,[[1,true]]);
 cdp.setAgentActive(a,false);assert.equal(cdp.isAttached(a),true);assert.deepEqual(events.at(-1),[1,false]);
 await cdp.attach(b);cdp.setAgentActive(b,true);assert.equal(a.debugger.isAttached(),false);assert.equal(a.debugger.listenerCount('message'),0);
 b.debugger.detach();assert.deepEqual(events.at(-1),[2,false]);assert.equal(cdp.isAttached(b),false);
 await cdp.attach(a);cdp.setAgentActive(a,true);a.emit('destroyed');assert.deepEqual(events.at(-1),[1,false]);
});
test('background connection updates report its own tab id, not the visible tab',()=>{
 const {BrowserPane}=load('../electron/main/browser-view.ts');const events=[];const pane=new BrowserPane(state=>events.push(state));const a=guest(1),b=guest(2);
 pane.entries.set('session:a:browser',{view:{webContents:a},favicon:''});pane.entries.set('session:b:browser',{view:{webContents:b},favicon:''});pane.activeKey='session:b:browser';
 pane.setAgentConnected(1,true);assert.equal(events[0].tabId,'session:a:browser');assert.equal(events[0].agentConnected,true);assert.equal(pane.getState().agentConnected,false);
 pane.setAgentConnected(1,false);assert.equal(events[1].tabId,'session:a:browser');assert.equal(events[1].agentConnected,false);
});
test('tab activity badge does not replace site icon or user-selected state',()=>{
 const source=readFileSync(new URL('../src/components/workpanel/WorkPanel.tsx',import.meta.url),'utf8');
 assert.match(source,/isBrowserTab && tab\.agentConnected === true/);assert.match(source,/agentConnected && "is-agent-connected"/);assert.match(source,/className="work-panel-tab-ai"/);assert.match(source,/selected && "active"/);assert.match(source,/<BrowserTabIcon favicon=\{favicon\}/);
});

test('failed connection initialization clears active presence',async()=>{const events=[],cdp=new BrowserCdp((wc,on)=>events.push(on)),a=guest(9);cdp.setAgentActive(a,true);a.debugger.sendCommand=async()=>{throw Error('init failed');};await assert.rejects(cdp.attach(a),/init failed/);assert.deepEqual(events,[true,false]);assert.equal(cdp.isAttached(a),false);});

test('destroyed guest cleanup does not access its invalid native debugger getter', async () => {
 const wc=guest(20),debuggerSession=wc.debugger,cdp=new BrowserCdp();
 await cdp.attach(wc);
 wc.isDestroyed=()=>true;
 Object.defineProperty(wc,'debugger',{get(){throw Error('Object has been destroyed');}});
 assert.doesNotThrow(()=>wc.emit('destroyed'));
 assert.equal(debuggerSession.listenerCount('message'),0);
 assert.equal(wc.listenerCount('did-navigate'),0);
 assert.doesNotThrow(()=>cdp.detach());
});

test('DOM raw input requires the matching focused host webview and rechecks after awaiting', async () => {
 for(const hostFocused of [false,true]) {
  const wc=guest(21),cdp=new BrowserCdp(),sent=[];
  wc.isFocused=()=>true;
  wc.debugger.sendCommand=async method=>{sent.push(method);return {};};
  wc.hostWebContents={isDestroyed:()=>false,executeJavaScript:async()=>hostFocused?'focused':'background'};
  if(hostFocused)await cdp.send(wc,'Input.insertText',{text:'guest'});
  else await assert.rejects(cdp.send(wc,'Input.insertText',{text:'guest'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
  assert.equal(sent.includes('Input.insertText'),hostFocused);
 }
 const wc=guest(22),cdp=new BrowserCdp(),sent=[];
 let focused=true;
 wc.isFocused=()=>focused;
 wc.debugger.sendCommand=async method=>{sent.push(method);return {};};
 wc.hostWebContents={isDestroyed:()=>false,executeJavaScript:async()=>{focused=false;return 'focused';}};
 await assert.rejects(cdp.send(wc,'Input.insertText',{text:'stale'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
 assert.equal(sent.includes('Input.insertText'),false);
});

function pause(wc, match) {
  const prior = wc.debugger.sendCommand;
  const hit = Promise.withResolvers(), done = Promise.withResolvers();
  wc.debugger.sendCommand = async (method, params) => {
    if (typeof match === 'string' ? method === match : match(method, params)) {
      wc.debugger.sendCommand = prior;
      hit.resolve();
      return done.promise;
    }
    return prior(method, params);
  };
  return { hit: hit.promise, ...done };
}
const tree = id => ({ nodes: [{ nodeId: '1', backendDOMNodeId: id }] });
for (const event of ['did-navigate', 'did-navigate-in-page', 'disconnect', 'new snapshot', 'focus check']) {
  test('pending snapshot cannot commit after ' + event, async () => {
    const wc = guest(31), cdp = new BrowserCdp();
    wc.isFocused = () => true;
    wc.debugger.sendCommand = async () => tree(22);
    await cdp.attach(wc);
    const gate = pause(wc, 'Accessibility.getFullAXTree');
    const pending = cdp.snapshot(wc);
    await gate.hit;
    if (event === 'focus check') {
      const hit = Promise.withResolvers(), done = Promise.withResolvers();
      wc.hostWebContents = { isDestroyed: () => false, executeJavaScript: () => { hit.resolve(); return done.promise; } };
      gate.resolve(tree(11));
      await hit.promise;
      wc.emit('did-navigate');
      done.resolve('focused');
    } else {
      if (event === 'disconnect') wc.debugger.detach();
      else if (event !== 'new snapshot') wc.emit(event);
      if (event === 'disconnect' || event === 'new snapshot') {
        const latest = await cdp.snapshot(wc);
        const uid = [...latest.labels.keys()][0];
        gate.resolve(tree(11));
        await assert.rejects(pending, { code: 'UNAVAILABLE' });
        assert.equal(cdp.requireUid(uid), 22);
        return;
      }
      gate.resolve(tree(11));
    }
    await assert.rejects(pending, { code: 'UNAVAILABLE' });
  });
}

test('concurrent attach waits for initialization; obsolete failure cannot detach replacement', async () => {
  const wc = guest(32), cdp = new BrowserCdp();
  const gate = pause(wc, 'Page.enable');
  const first = cdp.attach(wc);
  await gate.hit;
  let finished = false;
  const second = cdp.attach(wc).then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  wc.debugger.detach();
  await cdp.attach(wc);
  gate.reject(Error('obsolete'));
  await Promise.all([assert.rejects(first), assert.rejects(second)]);
  assert.equal(cdp.isAttached(wc), true);
});

for (const external of [false, true]) test('viewport cleanup serializes reconnect, external=' + external, async () => {
  const wc = guest(33), cdp = new BrowserCdp();
  await cdp.automation(wc, { action: 'viewport', width: 400, height: 500, mobile: true });
  const gate = pause(wc, 'Emulation.clearDeviceMetricsOverride');
  const cleanup = cdp.detach();
  await gate.hit;
  const sent = [];
  wc.debugger.sendCommand = async method => { sent.push(method); return {}; };
  if (external) { wc.debugger.detach(); wc.debugger.attach(); }
  const next = cdp.attach(wc);
  await new Promise(resolve => setImmediate(resolve));
  if (!external) assert.deepEqual(sent, []);
  gate.resolve({});
  await Promise.all([cleanup, next]);
  assert.equal(sent.includes('Emulation.setTouchEmulationEnabled'), !external);
  await cdp.detach();
  assert.equal(wc.debugger.isAttached(), external);
});

for (const pressed of [false, true]) test('mouse does not continue across reconnect, pressed=' + pressed, async () => {
  const wc = guest(34), cdp = new BrowserCdp(), sent = [];
  wc.isFocused = () => true;
  const metrics = { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
  wc.debugger.sendCommand = async () => metrics;
  const gate = pause(wc, pressed ? (_, params) => params?.type === 'mousePressed' : 'Page.getLayoutMetrics');
  const pending = cdp.automation(wc, { action: 'mouse', gesture: 'click', x: 44, y: 40 });
  await gate.hit;
  wc.debugger.detach();
  wc.debugger.sendCommand = async method => { sent.push(method); return {}; };
  await cdp.attach(wc);
  gate.resolve(metrics);
  await assert.rejects(pending);
  assert.equal(sent.some(method => method.startsWith('Input.')), false);
});

test('navigation and automation share one debugger until the final owner releases', async () => {
  const wc = guest(35), cdp = new BrowserCdp(), other = new BrowserCdp();
  const commands = [], messages = [];
  wc.debugger.sendCommand = async method => { commands.push(method); return {}; };
  const observer = connection.acquireBrowserCdp(wc, method => messages.push(method), () => assert.fail('released'));
  assert.deepEqual(commands, []);
  await Promise.all([cdp.attach(wc), other.attach(wc)]);
  assert.equal(commands.filter(method => method === 'Console.enable').length, 1);
  wc.debugger.emit('message', {}, 'Console.messageAdded', { message: { text: 'hello' } });
  assert.equal(cdp.console()[0].text, 'hello');
  assert.deepEqual(messages, ['Console.messageAdded']);
  cdp.detach();
  other.detach();
  assert.equal(observer.isCurrent(), true);
  observer.release();
  assert.equal(wc.debugger.isAttached(), false);
  await assert.rejects(observer.send('Page.enable'));
});

test('switching guests captures the committed document after debugger initialization', async () => {
  const cdp = new BrowserCdp(), a = guest(36), b = guest(37);
  await cdp.attach(a);
  b.isFocused = () => true;
  b.debugger.sendCommand = async () => tree(37);
  const gate = pause(b, 'Page.enable');
  const pending = cdp.snapshot(b);
  await gate.hit;
  b.emit('did-navigate');
  gate.resolve({});
  const snapshot = await pending;
  assert.equal(cdp.requireUid([...snapshot.labels.keys()][0]), 37);
  assert.equal(a.debugger.isAttached(), false);
});

test('replacement controller waits for viewport cleanup on the same guest', async () => {
  const wc = guest(38), first = new BrowserCdp(), next = new BrowserCdp();
  await first.automation(wc, { action: 'viewport', width: 400, height: 500 });
  const gate = pause(wc, 'Emulation.clearDeviceMetricsOverride');
  const cleanup = first.detach();
  await gate.hit;
  let ready = false;
  const attached = next.attach(wc).then(() => { ready = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  gate.resolve({});
  await Promise.all([attached, cleanup]);
  assert.equal(next.isAttached(wc), true);
});
