import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,writeFileSync,mkdtempSync,existsSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';
const root=fileURLToPath(new URL('../',import.meta.url));
const edge=process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
function cssFile(file,seen=new Set()){
 if(seen.has(file))return '';seen.add(file);
 return readFileSync(file,'utf8').replace(/@import\s+["']([^"']+)["'][^;]*;/g,(_,spec)=>{
  if(spec.startsWith('.'))return cssFile(resolve(dirname(file),spec),seen);
  const shared=/^@asterdesk\/chat-ui\/(sidebar|messages|prose|readability)\.css$/.exec(spec);
  return shared?cssFile(resolve(root,`../../packages/chat-ui/src/${shared[1]}.css`),seen):'';
 }).replace(/^@theme\s*\{/gm,':root {');
}
const css=cssFile(join(root,'src/styles/globals.css'));
const editorSource=readFileSync(join(root,'src/features/chat/composer/editor.ts'),'utf8');
const editorJs=ts.transpileModule(editorSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
// Import only formatting helpers; selection/DOM routines below are the real editor module.
const sharedJs=ts.transpileModule(readFileSync(resolve(root,'../../packages/shared/src/session-link.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const chipJs=ts.transpileModule(readFileSync(join(root,'src/features/chat/composer/session-reference-chip.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const script=`const load=(source,require)=>{const exports={};new Function('exports','require',source)(exports,require);return exports;};const shared=load(${JSON.stringify(sharedJs)},()=>({}));const chips=load(${JSON.stringify(chipJs)},()=>shared);const exports={};const require=spec=>spec==='./session-reference-chip'?chips:shared;\n${editorJs}\n`+String.raw`
const results={};
const editor=document.getElementById('editor');editor.focus();editor.textContent='before middle after';
const selection=window.getSelection();selection.setBaseAndExtent(editor.firstChild,7,editor.firstChild,13);
exports.repaintEditorPreservingSelection(editor,()=>exports.paintEditorValue(editor,'before middle after',new Map(),x=>x,()=>{},()=>{}));
results.selection=exports.editorSelectionRange(editor);results.selectedText=selection.toString();
selection.setBaseAndExtent(editor.firstChild,13,editor.firstChild,7);
exports.repaintEditorPreservingSelection(editor,()=>exports.paintEditorValue(editor,'before middle after',new Map(),x=>x,()=>{},()=>{}));
results.reverse=[selection.anchorOffset,selection.focusOffset];
exports.setEditorCaret(editor,10);
exports.repaintEditorPreservingSelection(editor,()=>exports.paintEditorValue(editor,'before middle after',new Map(),x=>x,()=>{},()=>{}));
results.caret=exports.editorSelectionRange(editor);
results.referenceMap=[exports.sameEditorReferences(null,new Map()),exports.sameEditorReferences(new Map(),new Map())];
const ref={path:'a'};results.referenceMap.push(exports.sameEditorReferences(new Map([['x',ref]]),new Map([['x',ref]])));
results.referenceMap.push(exports.sameEditorReferences(new Map([['x',ref]]),new Map([['x',{path:'b'}]])));
document.getElementById('other').focus();const anchor=selection.anchorNode;
exports.repaintEditorPreservingSelection(editor,()=>{editor.textContent='different';});
results.focusStayed=document.activeElement.id==='other';
const token='\ue001',reference={id:'text',sessionId:'s',path:'C:/scratch/pasted-text.txt',name:'pasted-text.txt',kind:'file',mimeType:'text/plain',token};
let removed=null,expanded=false;
exports.paintEditorValue(editor,token,new Map([[token,reference]]),name=>'Remove '+name,value=>{
 removed=value;exports.paintEditorValue(editor,'',new Map(),x=>x,()=>{},()=>{});
},()=>{expanded=true;});
results.txtLabel=editor.querySelector('.composer-chip-name')?.textContent;
results.txtToken=exports.readEditorValue(editor);
editor.querySelector('.composer-chip-remove')?.click();
results.txtRemoved=removed===token && exports.readEditorValue(editor)==='' && !expanded;
const measure=id=>{const e=document.getElementById(id),r=e.getBoundingClientRect(),s=getComputedStyle(e);return {width:r.width,height:r.height,font:s.fontFamily,size:s.fontSize,line:s.lineHeight,color:s.color};};
results.images=['wide','tall'].map(id=>({frame:measure(id),image:measure(id+'-image')}));
results.themes={};for(const theme of ['dark','light']){document.documentElement.dataset.theme=theme;results.themes[theme]={body:measure('body-text'),tool:measure('tool-code'),toolOutput:measure('tool-output'),diff:measure('diff-text')};}const compactToolSample=document.createElement('span');compactToolSample.style.fontSize='var(--text-sm)';document.body.append(compactToolSample);results.compactToolSize=getComputedStyle(compactToolSample).fontSize;compactToolSample.remove();
(async()=>{
 const dock=document.getElementById('dock'),main=document.getElementById('chat');
 results.widths={};for(const exiting of [false,true]){
  dock.classList.toggle('is-exiting',exiting);dock.style.animationDuration='1000ms';dock.style.animationPlayState='paused';
  const animation=dock.getAnimations()[0];
  results.widths[exiting?'closing':'opening']=[0,250,500,750,1000,1500].map(time=>{animation.currentTime=time;return main.getBoundingClientRect().width;});
 }
 document.getElementById('results').textContent=JSON.stringify(results);
})().catch(e=>{document.getElementById('results').textContent=JSON.stringify({error:String(e)});});
`;
test('real DOM preserves paste selection, image aspect and stable transition layout in both themes',{skip:!existsSync(edge),timeout:60000},()=>{
 const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR??tmpdir(),'chat-dom-'));
 try{
  const html=`<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}</style><body>
  <div id="editor" contenteditable="true"></div><button id="other">other</button>
  <div class="thread-content"><div class="message-row assistant"><div class="prose-chat" id="body-text">English body</div></div>
  <div class="tool-row"><pre class="tool-row-content" id="tool-output"><code id="tool-code">English code</code></pre><div class="tool-diff"><div class="diff-line add"><span class="diff-line-text" id="diff-text">Added code</span></div></div></div>
  <div class="message-attachments"><button class="message-attachment-image" id="wide"><img id="wide-image" style="width:214px;height:21px" alt="wide"></button><button class="message-attachment-image" id="tall"><img id="tall-image" style="width:21px;height:214px" alt="tall"></button></div></div>
  <div style="display:flex;width:900px;height:300px"><div id="chat" style="flex:1;min-width:0">${'Long conversation text '.repeat(1000)}</div><aside id="dock" class="work-panel" style="--work-panel-width:340px"></aside></div>
  <pre id="results"></pre><script>${script.replaceAll('</script','<\\/script')}</script></body></html>`;
  const page=join(dir,'test.html');writeFileSync(page,html);
  const dom=execFileSync(edge,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking',`--user-data-dir=${join(dir,'profile')}`,'--window-size=1200,900','--virtual-time-budget=3000','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',timeout:45000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
  const raw=dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];assert.ok(raw,'browser measurements missing');
  const result=JSON.parse(raw.replaceAll('&quot;','"').replaceAll('&amp;','&'));assert.equal(result.error,undefined);
  assert.deepEqual(result.selection,{start:7,end:13});assert.equal(result.selectedText,'middle');assert.deepEqual(result.reverse,[13,7]);assert.deepEqual(result.caret,{start:10,end:10});assert.equal(result.focusStayed,true);
  assert.deepEqual(result.referenceMap,[false,true,true,false]);
  assert.equal(result.txtLabel,'pasted-text.txt');assert.equal(result.txtToken,'\ue001');assert.equal(result.txtRemoved,true);
  assert.ok(result.images[0].frame.width>result.images[0].frame.height*4,'panorama frame must not stretch to portrait height');
  assert.ok(result.images[1].frame.height>result.images[1].frame.width*4);
  for(const [direction,values] of Object.entries(result.widths)){
   const sign=direction==='opening'?-1:1;
   assert.ok(values.every((v,i)=>i===0||(v-values[i-1])*sign>=-0.5),'dock width moves monotonically');
   assert.ok(Math.abs(values.at(-1)-values.at(-2))<0.5,'chat width settles after the dock animation');
   assert.ok(Math.abs(values.at(-1)-(direction==='opening'?560:900))<1,'dock reaches its expected final allocation');
  }
  for(const theme of Object.values(result.themes)){
   for(const key of ['font','size','line','color'])assert.equal(theme.tool[key],theme.toolOutput[key],`tool content ${key} inherits`);
   assert.equal(theme.toolOutput.font,theme.body.font,'tool output uses the prose font family');assert.equal(theme.toolOutput.size,result.compactToolSize,'tool detail uses the compact text token');
   for(const key of ['font','size','line','color'])assert.equal(theme.diff[key],theme.body[key],`diff ${key}`);
  }
  console.log(JSON.stringify(result));
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
});
test('attachment metadata sync uses semantic map equality and preserves selection',()=>{
 const hook=readFileSync(join(root,'src/features/chat/composer/hooks/useComposerDraft.ts'),'utf8');
 assert.match(hook,/sameEditorReferences\(editorReferenceMapRef.current, referenceByToken\)/);
 assert.match(hook,/repaintEditorPreservingSelection\(element, \(\) => paintCurrentDraft\(element, value\)\)/);
});
