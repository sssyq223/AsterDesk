import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const editor=await import('../src/features/chat/composer/editor.ts');
const sessionClipboard=await import('../src/features/chat/composer/session-reference-clipboard.ts');
const shared=await import('@asterdesk/shared');
const {serializeComposerFileReferences}=shared;
function compile(file){
 const source=readFileSync(new URL('../src/features/chat/composer/'+file,import.meta.url),'utf8');
 return ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
}
const browserElementCode=compile('browser-element-attachment.ts');
const code=compile('hooks/useComposerAttachments.ts');
function fixture({home=false}={}){
 let text='prefix suffix',refs=[],saved,payload;
 const cache=new Map(),errors=[];
 const state={activeSessionId:home?null:'session',showToast:(message,{variant})=>{if(variant==='error')errors.push(message);}};
 const draft={ref:{current:{}},valueRef:{current:text},fileReferencesRef:{current:refs},snapshotReferences:()=>[],
  applyEditorDraft(value,references){text=value;refs=references;this.valueRef.current=value;this.fileReferencesRef.current=references;},
  replaceFileReferences(references){refs=references;this.fileReferencesRef.current=references;},commitEditorDom(){}};
 const modules={
  '@asterdesk/shared':shared,
  react:{useRef:v=>({current:v}),useState:v=>[v,()=>{}],useCallback:f=>f,useEffect:f=>{f();}},
  '../../../../stores/app-store':{useAppStore:{getState:()=>state},materializeDraftSession:async()=>{state.activeSessionId='session';return 'session';}},
  '../../../../lib/api':{api:{getDroppedFilePath:()=>null,pasteFiles:async(session,files)=>{assert.equal(session,'session');payload=files;saved={path:'C:/scratch/pasted-text.txt',name:files[0].name,kind:'file',mimeType:'text/plain'};return {files:[saved]};}}},
  '../../../../lib/composer-paste-file':{},
  '../../../../lib/composer-draft-cache':{HOME_DRAFT_KEY:'home',writeComposerDraft:(id,value)=>cache.set(id,value),deleteComposerDraft:id=>cache.delete(id)},
  '../../../../lib/composer-drop':{},
  '../editor':{...editor,readEditorValue:()=>text,editorSelectionRange:()=>({start:7,end:7})},
  '../session-reference-clipboard':sessionClipboard,
 };
 const win={setTimeout:f=>{f();return 0;}};
 function load(source){
  const exports={};
  new Function('require','exports','window',source)(id=>{assert.ok(modules[id],id);return modules[id];},exports,win);
  return exports;
 }
 modules['../browser-element-attachment']=load(browserElementCode);
 const exports=load(code);
 const controller=exports.useComposerAttachments({inputBlocked:false,activeSessionId:state.activeSessionId,draftKey:home?'home':'session',largePasteThreshold:10,t:k=>k,draft});
 return {controller,get:()=>({text,refs,saved,payload,cache,errors}),event:{currentTarget:draft.ref.current,preventDefault(){},clipboardData:{getData:type=>type==='text/plain'?'Long pasted text\n'.repeat(100):'',files:[],items:[]}}};
}
for(const home of [false,true])test(`large paste binds its visible TXT chip to the saved attachment (${home?'home':'session'})`,async()=>{
 const f=fixture({home});await f.controller.pasteClipboardFiles(f.event);
 const {text,refs,saved,payload,cache,errors}=f.get();assert.deepEqual(errors,[]);
 assert.equal(payload[0].mimeType,'text/plain');assert.ok(payload[0].data.byteLength>100);
 assert.equal(refs.length,1);const ref=refs[0];
 assert.ok(ref.token,'a large-text attachment must have an inline identity');
 assert.equal(text,`prefix ${ref.token}suffix`);
 assert.equal(ref.path,saved.path);assert.match(ref.name,/^pasted-text-.*\.txt$/);
 assert.equal(cache.get('session').fileReferences[0].token,ref.token,'draft restore keeps the chip binding');
 assert.match(serializeComposerFileReferences(text,refs),/pasted-text\.txt/);
 const deleted=text.replace(ref.token,'');
 // Even before React prunes the reference list, a deleted inline token cannot
 // fall through as a detached attachment at send time.
 assert.equal(serializeComposerFileReferences(deleted,refs),'prefix suffix');
});

// Execute the production draftSnapshot closure, rather than duplicating its
// attachment filter in this test. It is the payload handed to sendPrompt.
const draftSource=readFileSync(new URL('../src/features/chat/composer/hooks/useComposerDraft.ts',import.meta.url),'utf8');
const tree=ts.createSourceFile('draft.ts',draftSource,ts.ScriptTarget.Latest,true);
let snapshotDeclaration;
function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(tree)==='draftSnapshot')snapshotDeclaration=node;ts.forEachChild(node,visit);}
visit(tree);assert.ok(snapshotDeclaration);
const snapshotCode=ts.transpileModule('export const '+snapshotDeclaration.getText(tree)+';',{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
test('removing the large-text chip excludes its file from the actual submitted draft',async()=>{
 const f=fixture();await f.controller.pasteClipboardFiles(f.event);const {text,refs}=f.get();
 const exports={};new Function('fileReferencesRef','referenceSessionId','exports',snapshotCode)({current:refs},'session',exports);
 assert.equal(exports.draftSnapshot(text).fileReferences.length,1);
 assert.deepEqual(exports.draftSnapshot('prefix suffix').fileReferences,[]);
});
