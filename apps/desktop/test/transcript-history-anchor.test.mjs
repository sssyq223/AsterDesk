import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
const edge=process.env.ASTERDESK_TEST_BROWSER??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const code=ts.transpileModule(readFileSync(new URL('../src/lib/transcript-history-anchor.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
test('prepending complete groups preserves the latest reader position despite live tail growth',{skip:!existsSync(edge),timeout:60000},()=>{
 const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR??tmpdir(),'history-anchor-'));
 try{
 const page=join(dir,'test.html');
 writeFileSync(page,`<!doctype html><style>#scroller{height:240px;width:500px;overflow:auto;overflow-anchor:none}.row{height:120px}</style><div id="scroller">${Array.from({length:10},(_,i)=>`<div class="row" data-message-id="old${i}">message ${i}</div>`).join('')}</div><pre id="out"></pre><script>const exports={};${code}
 const el=document.getElementById('scroller');el.scrollTop=80;
 const initial=exports.captureHistoryAnchor(el);
 // The user continues upward while the next page is loading.
 el.scrollTop=40;const anchor=exports.captureHistoryAnchor(el);
 // Streaming below the viewport changes the total height independently.
 el.lastElementChild.style.height='700px';
 for(let i=0;i<4;i++){const r=document.createElement('div');r.className='row';r.dataset.messageId='new'+i;el.prepend(r);}
 const restored=exports.restoreHistoryAnchor(el,anchor),after=exports.captureHistoryAnchor(el);
 const firstTop=el.scrollTop;
 // A second page must also be reachable; there is no one-shot prepend latch.
 el.scrollTop=10;const second=exports.captureHistoryAnchor(el);const r=document.createElement('div');r.className='row';r.dataset.messageId='earlier';el.prepend(r);
 exports.restoreHistoryAnchor(el,second);const afterSecond=exports.captureHistoryAnchor(el);
 document.getElementById('out').textContent=JSON.stringify({initial,anchor,after,restored,firstTop,second,afterSecond});</script>`);
 const dom=execFileSync(edge,['--headless=new','--disable-gpu','--no-first-run',`--user-data-dir=${join(dir,'profile')}`,'--virtual-time-budget=1000','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']});
 const raw=dom.match(/<pre id="out">([^<]+)<\/pre>/)?.[1];assert.ok(raw);const result=JSON.parse(raw);
 assert.equal(result.restored,true);assert.deepEqual(result.after,result.anchor);
 assert.equal(result.firstTop,520,'only the 480px prepend changes scrollTop, not the live tail');
 assert.deepEqual(result.afterSecond,result.second);
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
