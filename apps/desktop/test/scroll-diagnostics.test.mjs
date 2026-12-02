import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { sanitizeScrollDiagnostics, createScrollDiagnosticWriter } = await import('../electron/main/scroll-diagnostics.ts');
const row = () => ({ event:'frame', ms:12, top:100, height:2000, viewport:800, width:900, body:2000, inset:200, count:10, loading:false, more:true, running:false, older:false });
const batch = () => ({ capture:'12345678-1234-1234-1234-123456789abc', startedAt:Date.now(), samples:[row()] });
test('only geometry and fixed event tags survive the host boundary',()=>{
 const input=batch();input.text='secret';input.sessionId='secret';input.samples[0].message='secret';
 const clean=sanitizeScrollDiagnostics(input);assert.ok(clean);assert.doesNotMatch(JSON.stringify(clean),/secret|sessionId|message/);
 for(const value of [null,{}, {...batch(),samples:Array(121).fill(row())}, {...batch(),capture:'../../arbitrary'}, {...batch(),samples:[{...row(),event:'message body'}]}, {...batch(),samples:[{...row(),top:NaN}]}, {...batch(),samples:[{...row(),loading:'body'}]}])assert.equal(sanitizeScrollDiagnostics(value),null);
});

test('first-frame geometry survives the main-process allowlist', () => {
 const input = batch(); input.samples[0].event = 'first-frame';
 assert.equal(sanitizeScrollDiagnostics(input).samples[0].event, 'first-frame');
});

for (const enabled of [true, false]) test(`preload exposes a synchronous diagnostic opt-in (${enabled})`, () => {
 const source = readFileSync(new URL('../electron/preload/index.ts', import.meta.url), 'utf8');
 const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
 let bridge;
 vm.runInNewContext(code, { exports: {}, process: { argv: enabled ? ['--asterdesk-scroll-diagnostics'] : [], platform: 'win32' },
  require: name => {
   if (name === 'electron') return { contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'piDesktop'); bridge = value; } }, ipcRenderer: {}, webUtils: {} };
   if (name === '@asterdesk/shared/protocol') return { IPC: {}, IPC_WHITELIST: new Set() };
   throw Error(name);
  } });
 assert.equal(bridge.scrollDiagnosticsEnabled, enabled);
});
test('writer persists sanitized batches, rotates and bounds both files',async()=>{
 const root=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'scroll-log-test-'));
 try{const write=createScrollDiagnosticWriter(root);assert.equal(await write(batch()),true);const file=join(root,'logs','scroll-diagnostics.jsonl');assert.equal(JSON.parse(await readFile(file,'utf8')).samples.length,1);
 await writeFile(file,'x'.repeat(2*1024*1024));assert.equal(await write(batch()),true);assert.equal((await stat(file+'.1')).size,2*1024*1024);assert.ok((await stat(file)).size<65536);assert.equal(await write({text:'no'}),false);
 const results=await Promise.all(Array.from({length:30},()=>write(batch())));assert.ok(results.some(v=>!v));assert.ok((await stat(file)).size<=2*1024*1024);
 }finally{await rm(root,{recursive:true,force:true})}
});
for (const enabled of [true, false]) test(`registered diagnostic handler gates captures with launch flag (${enabled})`, async () => {
 const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'scroll-ipc-test-'));
 try {
  const text = readFileSync(new URL('../electron/main/ipc/diagnostics-ipc.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const handlers = new Map(); const exports = {};
  const channels = { scrollDiagnostics: 'scroll', logOpenFolder: 'logs', windowToggleDevTools: 'tools', windowReload: 'reload' };
  vm.runInNewContext(code, { exports, require: name => {
   if (name === 'electron') return { app: { commandLine: { hasSwitch: key => enabled && key === 'scroll-diagnostics' } }, shell: { openPath: async () => {} } };
   if (name === '../scroll-diagnostics') return { createScrollDiagnosticWriter };
   if (name === 'node:fs') return { mkdirSync() {} };
   if (name === 'node:path') return { join };
   if (name === '@asterdesk/shared') return { IPC: { invoke: channels } };
   throw Error(name);
  } });
  exports.registerDiagnosticsIpc({ registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, dataDir: root, stripWinLongPrefix: p => p, isDeveloperMode: () => false, getMainWindow: () => null });
  assert.equal((await handlers.get('scroll')()).enabled, enabled);
  if (!enabled) {
   assert.equal(await handlers.get('scroll')(batch()), false);
   await assert.rejects(stat(join(root, 'logs', 'scroll-diagnostics.jsonl')), { code: 'ENOENT' });
   return;
  }
  assert.equal(await handlers.get('scroll')(batch()), true);
  const persisted = JSON.parse(await readFile(join(root, 'logs', 'scroll-diagnostics.jsonl'), 'utf8'));
  assert.equal(persisted.capture, batch().capture);
  assert.equal(persisted.samples[0].top, 100);
  assert.equal(await handlers.get('scroll')({ arbitraryText: 'must not persist' }), false);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test('reused end geometry remains distinguishable after sanitization', () => {
 const input = batch(); input.samples[0] = {...row(), event:'end', geometryReused:true};
 assert.equal(sanitizeScrollDiagnostics(input).samples[0].geometryReused, true);
 input.samples[0].geometryReused = 'untrusted text';
 assert.equal(sanitizeScrollDiagnostics(input), null);
});

test('frame attribution fields survive the allowlist and reject unbounded text', () => {
 const input = batch();
 Object.assign(input.samples[0], { frames:3, revealed:true, dockH:84, dockRows:'46,38', dockVar:135,
  dockRev:3, dockOwner:'12345678', dockPub:true, mut:'div.composer-progress-row +[] -[]' });
 const clean = sanitizeScrollDiagnostics(input).samples[0];
 assert.equal(clean.frames, 3); assert.equal(clean.revealed, true); assert.equal(clean.dockH, 84);
 assert.equal(clean.dockRows, '46,38'); assert.equal(clean.dockVar, 135); assert.equal(clean.dockRev, 3);
 assert.equal(clean.dockOwner, '12345678'); assert.equal(clean.dockPub, true);
 assert.match(clean.mut, /composer-progress-row/);
 for (const bad of [{ mut:'<script>' }, { mut:'a'.repeat(200) }, { dockRows:'1,2,x' },
  { dockOwner:'../../etc' }, { dockPub:'yes' }, { frames:'3' }])
  assert.equal(sanitizeScrollDiagnostics({ ...batch(), samples:[{ ...row(), ...bad }] }), null);
});
