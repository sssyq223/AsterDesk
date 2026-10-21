import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {dirname,resolve,join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
const edge=process.env.ASTERDESK_TEST_BROWSER??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
function styles(file,seen=new Set()){
 if(seen.has(file))return '';seen.add(file);
 return readFileSync(file,'utf8').replace(/@import\s+["']([^"']+)["'][^;]*;/g,(_,spec)=>spec.startsWith('.')?styles(resolve(dirname(file),spec),seen):'');
}
test('empty reconnect slots yield to resumed content without moving the elapsed header',{skip:!existsSync(edge),timeout:60000},()=>{
 const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR??tmpdir(),'retry-gap-'));
 try{
 const css=styles(fileURLToPath(new URL('../src/styles/globals.css',import.meta.url)));
 const html=`<!doctype html><html><meta charset="utf-8"><style>${css}</style><body><div class="thread-content" style="width:600px">
 <section id="turn" class="turn-process active"><button id="clock" class="tool-activity-header">Elapsed 26s</button><div id="phase" class="transcript-runtime-phase turn-process-runtime-phase"><div class="run-activity-indicator">Reconnecting</div></div><div id="body" class="turn-process-body"><div class="prose-chat">Resumed English response</div></div></section>
 <div id="prefix" class="transcript-runtime-status"><div id="prefixClock" class="transcript-runtime-timing">Elapsed</div><div id="prefixPhase" class="transcript-runtime-phase">Reconnecting</div></div>
 </div><pre id="out"></pre><script>
 const q=id=>document.getElementById(id),rect=id=>q(id).getBoundingClientRect();
 const samples=[];
 for(const theme of ['dark','light']){
 document.documentElement.dataset.theme=theme;
 for(const active of [true,false]){
 q('turn').classList.toggle('active',active);q('turn').removeAttribute('data-phase-empty');q('phase').removeAttribute('data-phase-empty');
 const before={clock:rect('clock').top,phaseHeight:rect('phase').height,body:rect('body').top};
 q('turn').dataset.phaseEmpty='true';q('phase').dataset.phaseEmpty='true';q('phase').textContent='';
 const after={clock:rect('clock').top,phaseHeight:rect('phase').height,body:rect('body').top,gap:rect('body').top-rect('clock').bottom};
 q('phase').removeAttribute('data-phase-empty');q('phase').textContent='Reconnecting again';q('turn').removeAttribute('data-phase-empty');
 samples.push({theme,active,before,after,retryHeight:rect('phase').height,normalGap:parseFloat(getComputedStyle(q('turn')).gap)});
 }
 q('prefix').removeAttribute('data-phase-empty');q('prefixPhase').removeAttribute('data-phase-empty');
 const prefixBefore=rect('prefix').height,prefixClock=rect('prefixClock').top;
 q('prefix').dataset.phaseEmpty='true';q('prefixPhase').dataset.phaseEmpty='true';q('prefixPhase').textContent='';
 samples.push({theme,prefixBefore,prefixAfter:rect('prefix').height,prefixClock,clockAfter:rect('prefixClock').top,clockHeight:rect('prefixClock').height,phaseHeight:rect('prefixPhase').height});
 }
 q('out').textContent=JSON.stringify(samples);
 </script></body></html>`;
 const page=join(dir,'check.html');writeFileSync(page,html);
 const dom=execFileSync(edge,['--headless=new','--disable-gpu','--no-first-run',`--user-data-dir=${join(dir,'profile')}`,'--virtual-time-budget=1000','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:45000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
 const raw=dom.match(/<pre id="out">([^<]+)<\/pre>/)?.[1];assert.ok(raw);
 const samples=JSON.parse(raw);console.log(JSON.stringify(samples));
 for(const sample of samples){
 if(sample.before){assert.equal(sample.after.phaseHeight,0);assert.equal(sample.after.clock,sample.before.clock);assert.equal(sample.after.gap,sample.normalGap);assert.ok(sample.after.body<sample.before.body);assert.ok(sample.retryHeight>0);}
 else{assert.equal(sample.phaseHeight,0);assert.equal(sample.prefixClock,sample.clockAfter);assert.equal(sample.prefixAfter,sample.clockHeight+12);assert.ok(sample.prefixAfter<sample.prefixBefore);}
 }
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
