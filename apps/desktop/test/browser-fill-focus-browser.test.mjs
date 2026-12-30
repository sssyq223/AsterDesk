import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync,readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';

const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('production browser fill preserves composer DOM focus and selection across guest documents', {
  skip:!existsSync(browser),timeout:60000,
}, () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch,'browser-fill-focus-'));
  try {
    const source = readFileSync(new URL('../electron/main/browser-cdp.ts',import.meta.url),'utf8');
    const code = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const automationSource = readFileSync(new URL('../electron/main/browser-automation.ts',import.meta.url),'utf8');
    const automationCode = ts.transpileModule(automationSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const connectionSource = readFileSync(new URL('../electron/main/browser-cdp-connection.ts',import.meta.url),'utf8');
    const connectionCode = ts.transpileModule(connectionSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const script = 'const automationExports = {};\n(function(exports){'+automationCode+'})(automationExports);\nconst connection = {}; (function(exports){'+connectionCode+'})(connection); const require = name => name === "./browser-cdp-connection" ? connection : automationExports; const exports = {};\n'+code+String.raw`
const checks = [];
const composer = document.getElementById('composer');
// Real DOM and Chromium focus behavior; only the Electron debugger bridge is
// adapted to execute production callFunctionOn declarations in each guest.
function guest(frame,id) {
  let attached=false;
  const wc={id,isDestroyed:()=>false,isFocused:()=>false,focus:()=>{throw Error('native focus forbidden');},
    getURL:()=> 'https://fixture.test/'+id,getTitle:()=> 'Fixture '+id,
    once(){},on(){},removeListener(){},debugger:{isAttached:()=>attached,attach(){attached=true;},detach(){attached=false;},on(){},off(){},
    async sendCommand(method,params){
      if(method==='Accessibility.getFullAXTree') return {nodes:['input','area','editable'].map((name,index)=>({nodeId:String(index),backendDOMNodeId:index+1,role:{value:'textbox'},name:{value:name}}))};
      if(method==='DOM.resolveNode') return {object:{objectId:['input','area','editable'][params.backendNodeId-1]}};
      if(method==='Runtime.callFunctionOn') {
        const fn=frame.contentWindow.Function('return ('+params.functionDeclaration+')')();
        const element=frame.contentDocument.getElementById(params.objectId);
        return {result:{value:fn.apply(element,(params.arguments??[]).map(arg=>arg.value))}};
      }
      return {};
    }}};
  return wc;
}
(async()=>{
  for(const [index,frame] of [...document.querySelectorAll('iframe')].entries()) {
    await new Promise(resolve=>{frame.onload=resolve;frame.srcdoc='<input id="input"><textarea id="area"></textarea><div id="editable" contenteditable="true"></div>';});
    const wc=guest(frame,index+1),cdp=new exports.BrowserCdp(undefined,()=>false,()=>true);
    const snapshot=await cdp.snapshot(wc);
    for(const [uid,label] of snapshot.labels) {
      const name=JSON.parse(label.slice(label.indexOf(' ')+1));
      const target=frame.contentDocument.getElementById(name);
      const events=[];
      target.addEventListener('input',()=>events.push('input'));
      target.addEventListener('change',()=>events.push('change'));
      composer.value='my unsent draft';composer.focus();composer.setSelectionRange(3,3);
      await cdp.fill(wc,uid,'agent text');
      checks.push({guest:index,field:name,filled:('value' in target?target.value:target.textContent)==='agent text',
        focused:document.activeElement===composer,selection:composer.selectionStart===3 && composer.selectionEnd===3,
        draft:composer.value==='my unsent draft',events:events.join(',')});
    }
  }
  document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error=>document.getElementById('results').textContent=JSON.stringify({error:String(error),checks}));
`;
    const page=join(dir,'test.html');
    writeFileSync(page,'<!doctype html><input id="composer"><iframe></iframe><iframe style="position:absolute;left:-10000px"></iframe><pre id="results"></pre><script>'+script.replaceAll('</script','<\\/script')+'</script>');
    const dom=execFileSync(browser,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking',
      '--user-data-dir='+join(dir,'profile'),'--virtual-time-budget=4000','--dump-dom',pathToFileURL(page).href],
    {encoding:'utf8',timeout:45000,maxBuffer:4*1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe']});
    const raw=dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw,'missing Chromium results');
    const result=JSON.parse(raw.replaceAll('&quot;','"').replaceAll('&amp;','&').replaceAll('&gt;','>').replaceAll('&lt;','<'));
    assert.equal(result.error,undefined,JSON.stringify(result));
    assert.equal(result.checks.length,6);
    for(const check of result.checks) {
      assert.ok(check.filled && check.focused && check.selection && check.draft,JSON.stringify(check));
      assert.equal(check.events,check.field==='editable'?'input':'input,change');
    }
  } finally {
    assert.ok(resolve(dir).startsWith(scratch+sep));
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
