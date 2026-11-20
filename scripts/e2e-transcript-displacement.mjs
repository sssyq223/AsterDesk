import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repositoryRoot, resolveElectronBinary } from './e2e/boot.mjs';

const root = repositoryRoot();
const require = createRequire(join(root, 'apps/desktop/package.json'));
const ts = require('typescript');
const dir = await mkdtemp(join(tmpdir(), 'asterdesk-displacement-'));
try {
  const source = await readFile(join(root, 'apps/desktop/src/lib/transcript-displacement-diagnostics.ts'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  await writeFile(join(dir, 'index.html'), '<!doctype html><style>#viewport{height:300px;overflow:auto;overflow-anchor:none}#content{padding-bottom:50px}#spacer{height:100px}p{margin:0;height:60px}</style><div id="viewport"><div id="content"><div id="spacer"></div><p data-message-id="12345678-1234-1234-1234-123456789abc">Stable anchor</p><div style="height:900px"></div></div></div>');
  const probe = `async () => {
    const exports = {}; ${code}
    const el = document.getElementById('viewport'), content = document.getElementById('content');
    const batches = [];
    const stop = exports.observeTranscriptDisplacement(el, content, '12345678-1234-1234-1234-123456789abc',
      () => ({loading:false,more:false,count:1,running:true,older:false}), async b => batches.push(b));
    const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await frames();
    document.getElementById('spacer').style.height='75px'; await frames();
    document.getElementById('spacer').style.height='100px'; await frames();
    el.scrollTop=20; await frames();
    stop(); await new Promise(r => setTimeout(r,0));
    const rows=batches.flatMap(b=>b.samples);
    return { rows, top:el.scrollTop, padding:content.style.paddingBottom };
  }`;
  await writeFile(join(dir, 'main.cjs'), `const {app,BrowserWindow}=require('electron');
    app.setPath('userData',${JSON.stringify(join(dir, 'profile'))});
    app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
      try {await win.loadFile(${JSON.stringify(join(dir, 'index.html'))});
      console.log('DISPLACEMENT_PROBE '+JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(`(${probe})()`)})));
      app.quit();}catch(e){console.error(e);app.exit(1)}});`);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(resolveElectronBinary(root).electronBinary, [join(dir, 'main.cjs')], { env, windowsHide:true, stdio:['ignore','pipe','pipe'] });
  let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { output += b; });
  const timer = setTimeout(() => child.kill(), 30000);
  const exit = await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject); }).finally(() => clearTimeout(timer));
  assert.equal(exit, 0, output.slice(-2000));
  const line = output.split(/\r?\n/).find(s => s.startsWith('DISPLACEMENT_PROBE ')); assert.ok(line, output.slice(-2000));
  const result = JSON.parse(line.slice('DISPLACEMENT_PROBE '.length));
  const base = result.rows[0];
  assert.equal(base.event, 'start');
  assert.ok(result.rows.some(r => r.event === 'first-frame'));
  assert.ok(result.rows.some(r => r.anchorTop === base.anchorTop - 25 && r.top === 0));
  assert.ok(result.rows.some(r => r.anchorTop === base.anchorTop - 20 && r.anchorDocumentTop === base.anchorDocumentTop && r.top === 20));
  assert.equal(result.top, 20); assert.equal(result.padding, '');
  console.log(JSON.stringify({ ok:true, samples:result.rows.length, layoutReversal:true, scrollDistinguished:true }));
} finally { await rm(dir, { recursive:true, force:true }); }
