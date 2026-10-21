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
 const declarations=tree.statements.filter(n=>ts.isFunctionDeclaration(n)&&['MessageAttachmentImage','fitMessageThumbnail'].includes(n.name?.text)).map(n=>n.getText(tree)).join('\n');
 const hook=compile(read('../src/lib/use-referenced-image-data-url.ts'),{react:{useState:()=>[null,()=>{}],useEffect:()=>{}},'../stores/app-store':{useAppStore:f=>f({workspace:{path:'root'}})},'./referenced-image-cache':cache}).useReferencedImageDataUrl;
 const prelude=`const {useState,useEffect}=require('react');const {useReferencedImageDataUrl}=require('hook');const {cachedImageSize,rememberImageSize}=require('cache');${source.match(/const MESSAGE_THUMBNAIL_MAX = \d+;/)[0]}const FileRefChip=()=>null;const ImageLightbox=()=>null;`;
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
 assert.equal(img(source).type,'img');assert.deepEqual(img(source).props.style,{width:160,height:16});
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
