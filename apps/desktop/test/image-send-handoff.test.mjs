import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import {createHash} from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {api}=await import('../src/lib/api.ts');
const cache=await import('../src/lib/referenced-image-cache.ts');
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
function compile(source,mocks){const exports={};const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;new Function('require','exports',code)(id=>mocks[id]??{},exports);return exports;}
const jsx=(type,props)=>({type,props});
function imageComponent(){
 const source=read('../src/features/chat/transcript/shared.tsx');
 const tree=ts.createSourceFile('shared.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const declarations=tree.statements.filter(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='MessageAttachmentImage').map(n=>n.getText(tree)).join('\n');
 const hook=compile(read('../src/lib/use-referenced-image-data-url.ts'),{react:{useState:()=>[null,()=>{}],useEffect:()=>{}},'../stores/app-store':{useAppStore:f=>f({workspace:{path:'root'}})},'./referenced-image-cache':cache}).useReferencedImageDataUrl;
 const prelude=`const {useState,useEffect}=require('react');const {useReferencedImageDataUrl}=require('hook');const FileRefChip=()=>null;const ImageLightbox=()=>null;`;
 return compile(prelude+declarations,{react:{useState:v=>[v,()=>{}],useEffect:()=>{}},hook:{useReferencedImageDataUrl:hook},cache,'react/jsx-runtime':{jsx,jsxs:jsx}}).MessageAttachmentImage;
}
test('composer, optimistic image and hash echo share one read and first-frame dimensions',async()=>{
 const OldImage=globalThis.Image;let reads=0;
 globalThis.Image=class {naturalWidth=1200;naturalHeight=120;complete=false;set src(value){this.complete=true;queueMicrotask(()=>this.onload?.());}};
 const data='data:image/png;base64,'+Buffer.from('handoff-image').toString('base64');
 api.fsReadImageDataUrl=async()=>{reads++;return {kind:'image',dataUrl:data};};
 try{
 const first=cache.loadReferencedImage('root','image-path','image/png');
 const concurrent=cache.loadReferencedImage('root','image-path','image/png');
 assert.equal(first,concurrent);const resource=await first;assert.equal(reads,1);
 assert.deepEqual(resource.size,{width:1200,height:120});
 const hash='attachments/'+createHash('sha256').update('handoff-image').digest('hex');
 assert.equal((await cache.loadReferencedImage('root',hash)).dataUrl,data);assert.equal(reads,1);
 const Component=imageComponent();
 const render=ref=>Component({attachment:{ref,mimeType:'image/png',name:'image.png'},onOpenFile:()=>{}});
 const source=render('image-path'),echo=render(hash);
 const img=tree=>tree.props.children[0].props.children;
 assert.equal(img(source).type,'img');assert.equal(img(source).props.style,undefined);assert.match(source.props.children[0].props.className,/message-attachment-square/);
 assert.deepEqual(img(echo).props.style,img(source).props.style);assert.equal(img(echo).props.src,img(source).props.src);
 assert.equal(cache.cachedReferencedImage('other-root','image-path'),null,'relative paths remain workspace-scoped');
 }finally{globalThis.Image=OldImage;}
});
test('failed image reads are retriable and do not poison the cache',async()=>{
 let reads=0;api.fsReadImageDataUrl=async()=>{reads++;throw Error('temporarily unavailable');};
 assert.equal(await cache.loadReferencedImage('root','failure'),null);
 assert.equal(await cache.loadReferencedImage('root','failure'),null);assert.equal(reads,2);
});
test('composer preloads saved previews and send waits before inserting its optimistic row',()=>{
 const preview=read('../src/features/chat/composer/hooks/useComposerImagePreview.ts');
 assert.match(preview,/loadReferencedImage\(workspaceRoot, reference.path, reference.mimeType\)/);
 assert.doesNotMatch(preview,/api\.fsReadImageDataUrl/);
 const submit=read('../src/features/chat/composer/hooks/useComposerSubmit.ts');
 assert.match(submit,/await Promise.all\(images.map/);
 assert.match(submit,/activeSessionId !== imageOwner/);
 assert.ok(submit.indexOf('await Promise.all(images.map')<submit.indexOf('const submittedDraftKey'));
});


const shared = await import('@asterdesk/shared');
const { createQueueSlice } = await import('../src/stores/slices/queue-slice.ts');
const deferred = () => {
 let resolve, reject;
 const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
 return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
function submitFixture({ running = true, paste = null, pending = false, queued = [] } = {}) {
 const image = deferred(), ack = deferred(), ipc = [], loads = [], direct = [], restored = [];
 let state = { activeSessionId: 'a', workspace: { path: 'root-a' }, runningSessions: { a: running },
  queuedPrompts: { a: queued }, pendingPlans: {}, agentStatuses: {}, sessions: [{ id: 'a' }], showToast() {} };
 const slice = createQueueSlice({ get: () => state,
  set: update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; },
  runtime: {}, promptAttachmentsFromDraft: refs => refs });
 state = { ...state, ...slice };
 api.queuePrompt = payload => { ipc.push(payload); return ack.promise; };
 const editor = { text: 'image prompt' };
 const draft = {
  ref: { current: editor }, fileReferencesRef: { current: [{ path: pending ? 'pending://image' : 'saved.png', name: 'saved.png', kind: 'image', mimeType: 'image/png' }] },
  draftSnapshot: text => ({ text, fileReferences: draft.fileReferencesRef.current.map(ref => ({ ...ref })) }),
  clearDraftForKey(key) { if (state.activeSessionId === key) { editor.text = ''; draft.fileReferencesRef.current = []; } },
  restoreDraftForKey(key, snapshot) { restored.push([key, snapshot]); if (state.activeSessionId === key) { editor.text = snapshot.text; draft.fileReferencesRef.current = snapshot.fileReferences; } },
 };
 const { useComposerSubmit } = compile(read('../src/features/chat/composer/hooks/useComposerSubmit.ts'), {
  react: { useState: value => [value, () => {}], useRef: value => ({ current: value }) },
  '@asterdesk/shared': shared,
  '../../../../stores/app-store': { useAppStore: { getState: () => state } },
  '../../../../lib/assistant-reply-quote': { getAssistantReplyQuote: () => null },
  '../../../../lib/composer-draft-cache': { draftKeyForSession: id => id ?? '__home__' },
  '../../../../lib/referenced-image-cache': { loadReferencedImage: (...args) => { loads.push(args); return image.promise; } },
  '../image-attachments': { isImageReference: ref => ref.kind === 'image' },
  '../editor': { readEditorValue: element => element.text },
 });
 const controller = useComposerSubmit({ value: editor.text, draftKey: 'a', activeSessionId: 'a',
  modelReady: true, sendBlocked: false, pasting: false, waitForPasting: () => paste?.promise ?? null,
  activeFileReferences: [], t: key => key, showToast() {}, draft,
  sendPrompt: running || queued.length ? slice.sendPrompt : async (...args) => { direct.push(args); return true; },
  steerPrompt: async (...args) => { direct.push(args); return true; },
 });
 return { controller, image, ack, ipc, loads, direct, draft, editor, restored, get: () => state,
  accept() { ack.resolve({ ...ipc[0], id: 'durable', position: 1, createdAt: new Date().toISOString() }); },
  navigate() { state.activeSessionId = 'b'; state.workspace = { path: 'root-b' }; editor.text = 'other draft'; draft.fileReferencesRef.current = []; },
 };
}

test('real submit and queue IPC do not wait for display load; Enter is singleflight through ACK', async () => {
 const f = submitFixture();
 const first = f.controller.submit();
 await f.controller.submit();
 assert.equal(f.ipc.length, 1);
 assert.equal(f.ipc[0].attachments[0].path, 'saved.png');
 assert.match(f.get().queuedPrompts.a[0].id, /^pending:/);
 assert.equal(f.editor.text, '');
 f.accept(); await first;
 assert.equal(f.get().queuedPrompts.a[0].id, 'durable');
 await f.controller.submit(); assert.equal(f.ipc.length, 1);
 f.navigate(); f.image.resolve(null); await tick();
 assert.equal(f.editor.text, 'other draft'); assert.equal(f.get().queuedPrompts.b, undefined);
 assert.deepEqual(f.loads, [['root-a', 'saved.png', 'image/png']]);
});

test('background image rejection is handled and never retracts an accepted queue entry', async () => {
 const f = submitFixture(); const sending = f.controller.submit();
 f.accept(); await sending; f.navigate();
 f.image.reject(new Error('display unavailable')); await tick();
 assert.equal(f.get().queuedPrompts.a[0].id, 'durable');
 assert.equal(f.editor.text, 'other draft'); assert.deepEqual(f.restored, []);
});

test('pending persistence still blocks queue IPC and failed pending references retain the draft', async () => {
 const paste = deferred(); const f = submitFixture({ paste, pending: true });
 const sending = f.controller.submit(); await f.controller.submit();
 assert.equal(f.ipc.length, 0); assert.equal(f.loads.length, 0);
 paste.resolve(); await sending;
 assert.equal(f.ipc.length, 0); assert.equal(f.editor.text, 'image prompt');
 f.draft.fileReferencesRef.current[0].path = 'saved.png';
 const retry = f.controller.submit(); await tick();
 assert.equal(f.ipc.length, 1); f.accept(); await retry; f.image.resolve(null);
});

test('navigation during persistence prevents admission to the new owner', async () => {
 const paste = deferred(); const f = submitFixture({ paste });
 const sending = f.controller.submit(); f.navigate(); paste.resolve(); await sending;
 assert.equal(f.ipc.length, 0); assert.equal(f.loads.length, 0); assert.equal(f.editor.text, 'other draft');
});

for (const mode of [false, true]) {
 test(`direct/steering image handoff still waits for warm cache (${mode})`, async () => {
  const f = submitFixture({ running: mode !== false });
  const sending = f.controller.submit(mode);
  assert.equal(f.direct.length, 0); assert.equal(f.editor.text, 'image prompt');
  f.image.resolve(null); await sending; assert.equal(f.direct.length, 1);
 });
}

test('direct immediate send retains the image barrier', async () => {
 const f = submitFixture({ running: false }); const sending = f.controller.submit('immediate');
 assert.equal(f.direct.length, 0); f.image.resolve(null); await sending; assert.equal(f.direct.length, 1);
});

for (const change of ['navigate', 'text', 'references']) {
 test(`late direct image load cannot send an obsolete draft (${change})`, async () => {
  const f = submitFixture({ running: false }); const sending = f.controller.submit();
  if (change === 'navigate') f.navigate();
  if (change === 'text') f.editor.text = 'new typing';
  if (change === 'references') f.draft.fileReferencesRef.current = [];
  f.image.resolve(null); await sending; assert.equal(f.direct.length, 0);
 });
}


for (const navigate of [false, true]) {
 test(`queue rejection restores only the submitted owner while image warming is pending (navigate=${navigate})`, async () => {
  const f = submitFixture(); const sending = f.controller.submit();
  if (navigate) f.navigate();
  f.ack.reject(new Error('admission rejected')); await sending;
  assert.equal(f.restored[0][0], 'a');
  assert.equal(f.restored[0][1].fileReferences[0].path, 'saved.png');
  assert.equal(f.editor.text, navigate ? 'other draft' : 'image prompt');
  assert.equal(f.get().queuedPrompts.a?.length ?? 0, 0);
  f.image.reject(new Error('late display failure')); await tick();
  assert.equal(f.restored.length, 1);
 });
}

test('late queue ACK and image completion stay with the submitting owner', async () => {
 const f = submitFixture(); const sending = f.controller.submit(); f.navigate();
 f.accept(); await sending; f.image.resolve(null); await tick();
 assert.equal(f.get().queuedPrompts.a[0].id, 'durable');
 assert.equal(f.get().queuedPrompts.b, undefined); assert.equal(f.editor.text, 'other draft');
});

test('a turn ending during persistence restores the direct-send warm barrier', async () => {
 const paste = deferred(); const f = submitFixture({ running: false, paste });
 f.get().runningSessions.a = true;
 const sending = f.controller.submit(); f.get().runningSessions.a = false;
 paste.resolve(); await tick(); assert.equal(f.direct.length, 0); assert.equal(f.loads.length, 1);
 f.image.resolve(null); await sending; assert.equal(f.direct.length, 1);
});


test('idle queue handoff admits once before image loading and preserves existing FIFO order', async () => {
 const queued = ['older-1', 'older-2'].map(id => ({ id, sessionId: 'a', content: id, createdAt: 1 }));
 const f = submitFixture({ running: false, queued });
 const reorders = [];
 api.reorderQueuedPrompt = async (...args) => { reorders.push(args); return { moved: true }; };
 const sending = f.controller.submit(); await f.controller.submit();
 assert.equal(f.ipc.length, 1, 'real queue IPC must not wait for display bytes');
 assert.equal(f.loads.length, 1); assert.equal(f.direct.length, 0);
 assert.deepEqual(f.get().queuedPrompts.a.slice(0, 2), queued);
 assert.match(f.get().queuedPrompts.a[2].id, /^pending:/);
 f.accept(); await sending;
 assert.deepEqual(f.get().queuedPrompts.a.map(row => row.id), ['older-1', 'older-2', 'durable']);
 assert.deepEqual(reorders, [['durable', { sessionId: 'a', targetId: 'older-2', placement: 'after' }]]);
 await f.controller.submit(); assert.equal(f.ipc.length, 1);
 f.image.resolve(null); await tick();
 assert.deepEqual(f.get().queuedPrompts.a.map(row => row.id), ['older-1', 'older-2', 'durable']);
});
