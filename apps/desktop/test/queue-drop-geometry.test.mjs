import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
const edge=process.env.ASTERDESK_TEST_BROWSER??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
function inline(file,seen=new Set()) {if(seen.has(file))return '';seen.add(file);return readFileSync(file,'utf8').replace(/@import\s+["']([^"']+)["'][^;]*;/g,(_,spec)=>spec.startsWith('.')?inline(resolve(dirname(file),spec),seen):'');}
test('queue insertion markers never move hit targets or snap the scrolling drag',{skip:!existsSync(edge),timeout:60000},()=>{
 const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR??tmpdir(),'queue-drag-'));
 try{
  const css=inline(fileURLToPath(new URL('../src/styles/globals.css',import.meta.url)))
    + inline(fileURLToPath(new URL('../../../packages/chat-ui/src/queued-prompts.css',import.meta.url)));
  const page=join(dir,'test.html');writeFileSync(page,`<!doctype html><html><meta charset="utf-8"><style>${css}</style><body><div id="queue" class="composer-queued-prompts" style="width:440px">${['a','b','c','d','e','f','g'].map(id=>`<div id="${id}" class="composer-queued-prompt">${id}</div>`).join('')}</div><pre id="out"></pre><script>
 const queue=document.getElementById('queue'),rows=[...queue.children];
 const measure=()=>rows.map(row=>{const r=row.getBoundingClientRect();return {id:row.id,y:r.y,height:r.height,width:r.width};});
 const height=queue.clientHeight,visible=measure().filter(row=>row.y<queue.getBoundingClientRect().bottom).length;
 const scrollbar=[getComputedStyle(queue).scrollbarWidth,getComputedStyle(queue,'::-webkit-scrollbar').display];
 queue.scrollTop=queue.scrollHeight;const lastVisible=rows.at(-1).getBoundingClientRect().bottom<=queue.getBoundingClientRect().bottom;
 const result=[];for(const theme of ['light','dark']){
 document.documentElement.dataset.theme=theme;queue.classList.add('is-reordering');queue.scrollTop=7;
 const before=measure();const target=rows[2];target.dataset.dropPosition='before';
 const marked=measure(),shadow=getComputedStyle(target).boxShadow;
 target.dataset.dropPosition='after';const after=measure();delete target.dataset.dropPosition;
 result.push({theme,before,marked,after,shadow,snap:getComputedStyle(queue).scrollSnapType,scrollTop:queue.scrollTop});
 }document.getElementById('out').textContent=JSON.stringify({result,height,visible,scrollbar,lastVisible});
 </script></body></html>`);
  const html=execFileSync(edge,['--headless=new','--disable-gpu','--no-first-run',`--user-data-dir=${join(dir,'profile')}`,'--virtual-time-budget=1000','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',maxBuffer:4*1024*1024,timeout:45000,stdio:['ignore','pipe','pipe']});
  const raw=html.match(/<pre id="out">([^<]+)<\/pre>/)?.[1];assert.ok(raw);
  const {result: themes,height,visible,scrollbar,lastVisible}=JSON.parse(raw);
  assert.equal(height,170);assert.equal(visible,5);assert.deepEqual(scrollbar,['none','none']);assert.equal(lastVisible,true);
  for(const result of themes){assert.deepEqual(result.before,result.marked);assert.deepEqual(result.before,result.after);assert.equal(result.snap,'none');assert.match(result.shadow,/inset/);assert.ok(result.before[0].height>0);}
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
