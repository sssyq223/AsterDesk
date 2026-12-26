import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";
const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string) {
 const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
 if (first < 0 || last < 0) throw Error(start);
 return source.slice(first, last);
}
function harness(tab = new Map<string, string>(), host = 'host_1', device = 'dev_1', jpeg = 'data:image/jpeg;base64,/9j/AAAA/9k=') {
 return new Function('tab','host','device','jpeg',`
    const clearPrediction=()=>{},requestPrediction=()=>{};
 const sessionStorage={getItem:key=>tab.get(key)??null,setItem:(key,value)=>tab.set(key,value),removeItem:key=>tab.delete(key)};
 const URL={createObjectURL:file=>'blob:'+file.name,revokeObjectURL:()=>{}};
 const Image=class { naturalWidth=800;naturalHeight=400;async decode(){if(jpeg==='undecodable')throw Error('unsupported image')} };
 const document={createElement:()=>({getContext:()=>({drawImage(){}}),toDataURL:()=>jpeg})};
 const storage=new Map(),localStorage={getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
 const prompt={value:'改完提交推送一版',style:{},scrollHeight:30},button={dataset:{},setAttribute:()=>{}},$=selector=>selector==='#prompt'?prompt:button;
 const DRAFT_KEY_PREFIX='draft:',NEW_CONVERSATION_DRAFT='new',WebSocket={OPEN:1};
 let ws={readyState:1},currentSession='s',sessionSelection=1,creatingConversation=false,activeTurnId='active',turnState={active:true},pendingAttachments=[],queuedTurns=[],timerHandle=null,transcript=new Map(),hasMoreHistory=false;
 ${section('function recordCompaction(', 'function startCompaction(')}
 const envelopeTime=envelope=>Date.parse(envelope?.occurredAt)||Date.now();
 const serverNow=()=>Date.now();
 const selectedSessionSync={revision:0},text=v=>String(v??'');
 ${section('function messageText(', 'function formatElapsed(')}
 ${section('function applyMessageEvent(', 'function applyProviderReconnect(')}
 ${section('const draftVersions=', 'function syncComposerInset(')}
 ${section('function queueSummary(', 'function openQueueEditor(')}
 ${section('async function cancelQueuedTurn(', 'let queueBusy=')}
 ${section('const submittedPrompts=', 'function queuedTurnCopy(')}
 ${section('function renderSubmitControl(', 'const PERMISSION_LABELS=')}
 let historyCursor=null,historyTurns=new Map();
 ${section('function handleSessionEvent(', 'function rpc(')}
 ${section('function applySelectedSnapshot(', 'async function reconcileSelectedSession(')}
 let remoteContextUsage=null,oldestItemId=null,pendingInteractions=[];
 const applyRemoteContextUsage=()=>{},enqueueInteraction=()=>{},renderComposerControls=()=>renderSubmitControl();
 const renderQueue=()=>renderSubmitControl(),renderTranscript=()=>renderSubmitControl(),renderPendingAttachments=()=>renderSubmitControl();
 const isFirstConversationRequest=()=>false,mobileUuid=()=>String(++sequence);
 ${section('function applyHistoryTurns(', 'async function completeHistoryTurn(')}
 const placements=[];const beginSubmittedReading=(...args)=>placements.push(args),resetSubmittedReading=()=>{},startTimer=()=>{turnState.active=true},scrollToLatest=()=>{},finishTimer=()=>{turnState.active=false},showToast=()=>{};
 let sequence=0,resolve,reject;
 const call=()=>new Promise((done,fail)=>{resolve=done;reject=fail});
 ${section("$('#send').onclick=", "$('#attach').onclick=")}
 const identify=(hostId,subject)=>{queuePreviews.identify({server:{hostId},principal:{subject},token:'private-token'})};
 identify(host,device);saveCurrentDraft();renderSubmitControl();
 return {
  identify,images:turn=>queuedTurnImages(turn),cancel:turn=>cancelQueuedTurn(turn),
  image:(id='upload-secret')=>{const attachment={id,name:'private-name.png',mimeType:'image/png'};rememberAttachmentPreview(attachment,{type:'image/png',name:'original-private-name.png'});pendingAttachments.push(attachment)},
  send:()=>button.onclick(),resolve:value=>resolve(value),fail:code=>reject(Object.assign(Error('连接已断开'),{code})),
  disconnect:()=>{reject(Error('连接已断开'));saveCurrentDraft();sessionSelection++},
  reconnect:snapshot=>{saveCurrentDraft();applySelectedSnapshot({session:{id:'s',status:'running'},snapshot});applyDraft(loadDraft('s'))},
  fallback:()=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'turn.queued',turnId:'late'}),
  event:turns=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'session.changed',payload:{queuedTurns:turns}}),
  foreign:()=>handleSessionEvent({scope:'session',sessionId:'other',kind:'session.changed',payload:{queuedTurns:[]}}),
  queued:turn=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'turn.queued',payload:{turn}}),
  idle:()=>{turnState.active=false;activeTurnId=null},
  started:turnId=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'turn.started',turnId}),
  message:message=>applyMessageEvent({type:'message_end',message},'complete',{turnId:message.turnId}),
  edit:value=>{prompt.value=value;saveCurrentDraft();renderSubmitControl()},
  attach:id=>pendingAttachments.push({id,name:id}),
  switchSession:()=>{saveCurrentDraft();currentSession='other';sessionSelection++;transcript=new Map();applyDraft('other draft');saveCurrentDraft()},
  state:()=>({draft:prompt.value,saved:loadDraft('s'),other:loadDraft('other'),queue:queuedTurns,action:button.dataset.action,active:turnState.active,placements,messages:[...transcript.values()],attachments:pendingAttachments})
 };
 `)(tab,host,device,jpeg);
}
const queued = { id: 'q', status: 'queued', idempotencyKey: 'mobile-1', queuedInput: { text: '改完提交推送一版' } };
describe('mobile live queue and send recovery', () => {
 it('anchors an ordinary follow-up when sent and a queued request only when it starts', async () => {
  const direct=harness();direct.idle();const pending=direct.send();
  expect(direct.state().placements).toEqual([['1']]);direct.resolve({turn:{id:'direct',status:'running'}});await pending;
  const queue=harness(),waiting=queue.send();expect(queue.state().placements).toEqual([]);
  queue.resolve({turn:queued});await waiting;expect(queue.state().placements).toEqual([]);
  queue.message({id:'1',role:'user',turnId:'q',content:'改完提交推送一版'});
  expect(queue.state().messages[0].status).toBe('queued');expect(queue.state().placements).toEqual([]);
  queue.started('q');expect(queue.state().placements).toEqual([['1',false]]);
  queue.started('q');expect(queue.state().placements).toHaveLength(1);
 });
 it('applies desktop additions, edits, reorder and removal without changing the draft or running control', () => {
  const api=harness();api.edit('');api.event([queued]);
  expect(api.state()).toMatchObject({queue:[queued],draft:'',action:'stop',active:true});
  const second={...queued,id:'q2',queuedInput:{text:'second'}};
  api.event([second,{...queued,queuedInput:{text:'edited'}}]);expect(api.state().queue.map((turn: {id:string})=>turn.id)).toEqual(['q2','q']);
  expect(api.state().queue[1].queuedInput.text).toBe('edited');api.foreign();expect(api.state().queue).toHaveLength(2);
  api.event([]);expect(api.state()).toMatchObject({queue:[],draft:'',action:'stop',active:true});
 });
 it('does not restore an accepted queue prompt when the response is lost', async () => {
  const api=harness(),pending=api.send();api.queued(queued);api.fail();await pending;
  expect(api.state()).toMatchObject({draft:'',saved:'',queue:[queued],action:'stop'});
 });
 it('clears only the failed submission restored before a recovered queue confirms acceptance', async () => {
  const api=harness(),pending=api.send();api.fail();await pending;
  expect(api.state().draft).toBe('改完提交推送一版');api.event([queued]);
  expect(api.state()).toMatchObject({draft:'',saved:'',queue:[queued],action:'stop'});
  expect(api.state().messages[0]).toMatchObject({status:'queued',turnId:'q'});
 });
 it('preserves a newer draft even if edited back to the original text', async () => {
  const api=harness(),pending=api.send();api.fail();await pending;api.edit('new text');api.edit('改完提交推送一版');api.event([queued]);
  expect(api.state().draft).toBe('改完提交推送一版');expect(api.state().saved).toBe('改完提交推送一版');
 });
 it('preserves new text and attachments when an earlier send succeeds', async () => {
  const api=harness();api.attach('old');const pending=api.send();api.edit('new text');api.attach('new');api.resolve({turn:queued});await pending;
  expect(api.state()).toMatchObject({draft:'new text',saved:'new text',attachments:[{id:'new'}]});
 });
 it('does not overwrite a new draft on send failure', async () => {
  const api=harness(),pending=api.send();api.edit('new text');api.fail();await pending;
  expect(api.state()).toMatchObject({draft:'new text',saved:'new text'});
 });
 it.each(['success','failure'])('isolates a late %s from another selected session', async outcome => {
  const api=harness(),pending=api.send();api.switchSession();
  if(outcome==='success')api.resolve({turn:queued});else api.fail();await pending;
  expect(api.state()).toMatchObject({draft:'other draft',other:'other draft',queue:[],messages:[]});
  expect(api.state().saved).toBe(outcome==='failure'?'改完提交推送一版':'');
 });
 it('retains a rejected send through the actual reconnect draft-save and snapshot order', async () => {
  const api=harness(),pending=api.send();api.disconnect();await pending;api.reconnect({items:[],queuedTurns:[]});
  expect(api.state()).toMatchObject({draft:'改完提交推送一版',saved:'改完提交推送一版'});
 });
 it.each(['queued','running','completed'])('confirms a lost response from a %s recovery snapshot', async status => {
  const api=harness();api.attach('old');const pending=api.send();api.disconnect();await pending;
  const snapshot=status==='queued'?{queuedTurns:[queued],items:[]}:status==='running'?{queuedTurns:[],activeTurn:{...queued,status:'running'},items:[]}:{queuedTurns:[],items:[{id:'1',itemType:'message',turnId:'q',content:{id:'1',role:'user',text:'改完提交推送一版'}}]};
  api.reconnect(snapshot);expect(api.state()).toMatchObject({draft:'',saved:'',attachments:[],action:'stop'});
 });
 it('ignores a delayed turn/get fallback after selecting another session', async () => {
  const api=harness();api.fallback();api.switchSession();api.resolve({turn:queued});await Promise.resolve();
  expect(api.state()).toMatchObject({queue:[],draft:'other draft'});
 });
 it('retains queue content when an ordered metadata event omits prompt text', () => {
  const api=harness();api.event([queued]);api.event([{id:'q',status:'queued',queuePosition:2}]);
  expect(api.state().queue[0]).toMatchObject({queuedInput:queued.queuedInput,queuePosition:2});
 });
});

const photo = { ...queued, queuedInput: { text: 'private-caption', attachmentNames: ['private-name.png'] } };
const thumbnail = 'data:image/jpeg;base64,/9j/AAAA/9k=';
async function sendPhoto(tab: Map<string, string>, jpeg = thumbnail) {
 const api=harness(tab,'host_1','dev_1',jpeg);api.image();const pending=api.send();api.resolve({turn:photo});await pending;
 return api;
}
describe('tab-scoped mobile queue image recovery', () => {
 it('prefers the original blob, reconnects and reloads by turn ID after a keyless reorder', async () => {
  const tab=new Map<string,string>(),api=await sendPhoto(tab);
  expect(api.images(photo)[0].src).toBe('blob:original-private-name.png');
  api.reconnect({items:[],queuedTurns:[photo]});expect(api.images(photo)[0].src).toBe('blob:original-private-name.png');
  const fresh=harness(tab),other={...photo,id:'other',idempotencyKey:'mobile-other'};
  fresh.reconnect({items:[],queuedTurns:[photo,other]});fresh.event([{id:'other',status:'queued'},{id:'q',status:'queued'}]);
  expect(fresh.images({id:'q'})).toMatchObject([{src:thumbnail}]);expect(fresh.images(other)).toEqual([]);
  expect(fresh.images({...photo,id:'different'})).toEqual([]);
  expect(fresh.images({...photo,idempotencyKey:'mobile-other'})).toEqual([]);
  expect(JSON.stringify([...tab])).not.toMatch(/private|blob:|upload-secret|改完提交推送一版/);
  fresh.foreign();fresh.switchSession();expect(fresh.images(photo)).toEqual([]);
  expect(harness(tab).images(photo)).toMatchObject([{src:thumbnail}]);
 });
 it('binds an acknowledgement without an echoed key even after switching sessions',async()=>{
  const tab=new Map<string,string>(),api=harness(tab);api.image();const pending=api.send();api.switchSession();
  api.resolve({turn:{id:'q',status:'queued'}});await pending;expect(api.images({id:'q'})).toEqual([]);
  const restored=harness(tab);restored.reconnect({items:[],queuedTurns:[{id:'q',status:'queued'}]});
  expect(restored.images({id:'q'})).toMatchObject([{src:thumbnail}]);
 });
 it('recovers by submission key after a lost response and ignores unrelated membership updates',async()=>{
  const tab=new Map<string,string>(),api=harness(tab);api.image();const pending=api.send();api.event([]);api.disconnect();await pending;
  const fresh=harness(tab);fresh.reconnect({items:[],queuedTurns:[photo]});expect(fresh.images({id:'q'})).toMatchObject([{src:thumbnail}]);
  fresh.started('q');expect(tab.size).toBe(0);
 });
 it.each(['cancel','membership','snapshot','started'])('forgets a confirmed removal via %s',async how=>{
  const tab=new Map<string,string>();await sendPhoto(tab);const api=harness(tab);api.reconnect({items:[],queuedTurns:[photo]});
  expect(api.images(photo)).toHaveLength(1);
  if(how==='cancel'){const pending=api.cancel(photo);expect(api.images(photo)).toHaveLength(1);api.resolve({canceled:true});await pending}
  else if(how==='membership')api.event([]);else if(how==='started')api.started('q');else api.reconnect({items:[],queuedTurns:[]});
  expect(api.images(photo)).toEqual([]);expect(tab.size).toBe(0);
 });
 it('clears on host or device change, including in-memory previews',async()=>{
  const tab=new Map<string,string>(),api=await sendPhoto(tab);expect(tab.size).toBe(1);
  expect(harness().images(photo)).toEqual([]);api.identify('host_1','dev_2');expect(api.images(photo)).toEqual([]);expect(tab.size).toBe(0);
  await sendPhoto(tab);expect(harness(tab,'host_2').images(photo)).toEqual([]);expect(tab.size).toBe(0);
  await sendPhoto(tab);expect(harness(tab,'host_1','pairing:secret').images(photo)).toEqual([]);expect(tab.size).toBe(0);
 });
 it('does not resurrect a canceled turn from a late response',async()=>{
  const tab=new Map<string,string>(),api=harness(tab);api.image();const pending=api.send();api.queued(photo);api.event([]);api.resolve({turn:photo});await pending;
  expect(tab.size).toBe(0);
 });
 it('keeps saved previews across partial recovery until the host confirms membership',async()=>{
  const tab=new Map<string,string>(),api=await sendPhoto(tab);api.reconnect({items:[]});
  const fresh=harness(tab);fresh.reconnect({items:[],queuedTurns:[photo]});expect(fresh.images(photo)).toMatchObject([{src:thumbnail}]);
 });
 it('discards unaccepted previews on explicit host rejection but never persists an ordinary running turn',async()=>{
  const tab=new Map<string,string>(),api=harness(tab);api.image();const pending=api.send();api.fail('AGENT_BUSY');await pending;
  expect(tab.size).toBe(0);
  const direct=harness(tab);direct.idle();direct.image();const running=direct.send();await Promise.resolve();expect(tab.size).toBe(0);
  direct.resolve({turn:{id:'active',status:'running'}});await running;expect(tab.size).toBe(0);
 });
 it('bounds image count across turns and drops expired, corrupt or non-JPEG data at reload',async()=>{
  const tab=new Map<string,string>(),api=harness(tab);
  for(let i=1;i<=25;i++){
   api.image('upload-'+i);const pending=api.send();api.resolve({turn:{...photo,id:'q'+i,idempotencyKey:'mobile-'+i}});await pending;
  }
  const restored=harness(tab);expect(restored.images({id:'q1'})).toEqual([]);expect(restored.images({id:'q25'})).toMatchObject([{src:thumbnail}]);
  const [[storageKey,raw]]=[...tab];expect(raw.length).toBeLessThan(224*1024);
  const saved=JSON.parse(raw);expect(saved.images).toHaveLength(24);
  for(const bad of ['{','x'.repeat(225*1024),JSON.stringify({...saved,images:saved.images.map((row:object)=>({...row,at:Date.now()-3600001}))}),raw.replaceAll(thumbnail,'https://invalid.example/image')]){
   tab.set(storageKey,bad);expect(harness(tab).images({id:'q25'})).toEqual([]);expect(tab.size).toBe(0);
  }
 });
 it.each(['undecodable','data:image/jpeg;base64,/9j/'+'A'.repeat(9000),'https://invalid/'])('keeps invalid encodings out of session storage',async encoding=>{
  const tab=new Map<string,string>(),api=await sendPhoto(tab,encoding);expect(tab.size).toBe(0);
  expect(api.state().queue).toHaveLength(1);expect(api.images(photo)[0].src).toMatch(/^blob:/);
 });
 it('keeps sending and displaying blobs when storage is denied or full',async()=>{
  const tab=new Map<string,string>();tab.set=()=>{throw Error('quota')};tab.get=()=>{throw Error('denied')};tab.delete=()=>{throw Error('denied')};
  const api=await sendPhoto(tab);expect(api.state().queue).toHaveLength(1);expect(api.images(photo)[0].src).toMatch(/^blob:/);
  expect(tab.size).toBe(0);
 });
});

it('does not carry a late upload or the old file input into another session',async()=>{
 const api=new Function(`
  let currentSession='s',sessionSelection=1,ws={},complete;
  const currentSessionMeta={id:'s'},serverCapabilities={attachments:true},pendingAttachments=[],previews=[];
  const input={value:'old'},$=()=>input,sha256=async()=>'digest',fetch=async()=>({ok:true});
  const showToast=()=>{},renderPendingAttachments=()=>{},rememberAttachmentPreview=value=>previews.push(value);
  let started;const uploading=new Promise(resolve=>started=resolve);
  const call=async method=>{
   if(method==='attachment/create')return {attachment:{id:'a'},uploadTarget:'fake'};
   started();return new Promise(resolve=>complete=()=>resolve({attachment:{id:'a'}}));
  };
  ${section('async function uploadFiles(', 'function envelopeTime(')}
  return {uploadFiles,uploading,input,previews,pendingAttachments,finish:()=>{currentSession='other';sessionSelection++;input.value='new';complete()}};
 `)();
 const pending=api.uploadFiles([{type:'image/png',name:'photo.png',size:1}]);await api.uploading;
 expect(api.input.value).toBe('');api.finish();await pending;
 expect(api.input.value).toBe('new');expect(api.pendingAttachments).toEqual([]);expect(api.previews).toEqual([]);
});
