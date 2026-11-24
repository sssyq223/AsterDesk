import assert from 'node:assert/strict';
import test from 'node:test';
import {register} from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createRemoteAttachmentPreviews}=await import('../electron/main/remote-attachment-previews.ts');
const png='data:image/png;base64,aGVsbG8=';
function setup(options={}) {
 const reads=[];
 const api=createRemoteAttachmentPreviews({
  getHost:()=>({call:async(method,{id,messageId})=>{assert.equal(method,'session.getMessage');return {message:id==='s'&&messageId==='m'?{id:'m',attachments:[{kind:'image',ref:'attachment://saved-image',name:'image.png',mimeType:'image/png'},{kind:'file',ref:'C:/secret.txt'}]}:null};}}),
  readImage:async input=>{reads.push(input);return options.result||{kind:'image',dataUrl:png};},resize:async()=>options.resized||png,
 });return {api,reads};
}
test('reads only the attachment belonging to the requested canonical message',async()=>{
 const {api,reads}=setup();assert.deepEqual(await api.read({sessionId:'s',messageId:'m',attachmentIndex:0}),{dataUrl:png});assert.deepEqual(reads,[{ref:'attachment://saved-image',mimeType:'image/png'}]);
 for(const input of [{sessionId:'other',messageId:'m',attachmentIndex:0},{sessionId:'s',messageId:'other',attachmentIndex:0},{sessionId:'s',messageId:'m',attachmentIndex:1},{sessionId:'s',messageId:'m',attachmentIndex:-1}])await assert.rejects(api.read(input));
 assert.equal(reads.length,1);
});
test('bounds preview payloads and rejects missing or active content',async()=>{
 const input={sessionId:'s',messageId:'m',attachmentIndex:0};
 const huge='data:image/png;base64,'+'a'.repeat(200000);
 assert.deepEqual(await setup({result:{kind:'image',dataUrl:huge}}).api.read(input),{dataUrl:png});
 await assert.rejects(setup({result:{kind:'image',dataUrl:huge},resized:huge}).api.read(input));
 for(const result of [{kind:'missing'},{kind:'tooLarge'},{kind:'image',dataUrl:'data:image/svg+xml;base64,PHN2Zz4='}])await assert.rejects(setup({result}).api.read(input));
});
