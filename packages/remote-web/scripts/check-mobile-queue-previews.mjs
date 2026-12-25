import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Use the production upload, composer, queue and storage in one real tab. Only the host is fake.
export async function checkMobileQueuePreviews({call,evaluate,html,directory,settle}) {
  const fixture=`
    const fixtureSession={id:'queue-fixture',title:'Queue images',status:'running'};
    const fixturePhoto={id:'turn_photo',status:'queued',queuedInput:{text:'private-caption',attachmentNames:['private-name.png']}};
    const fixturePeer={...fixturePhoto,id:'turn_peer'};
    const fixtureAttachment={id:'private-upload-id',name:'private-name.png',mimeType:'image/png'};
    const fixtureReload=performance.getEntriesByType('navigation')[0].type==='reload';
    const fixtureThumb=()=>$('#queueStack [data-turn-id="turn_photo"] img');
    const fixtureStored=()=>sessionStorage.getItem('asterdesk.mobile.queue-previews.v1');
    window.fetch=async(url,options)=>({ok:url==='fake-upload'&&options.method==='PUT'&&options.body instanceof File});
    rpc=async(socket,method,params)=>{
      if(method==='session/attach')return {session:fixtureSession,snapshot:{items:[],
        activeTurn:{id:'turn_running',status:'running'},queuedTurns:fixtureReload?[fixturePhoto,fixturePeer]:[]}};
      if(method==='events/subscribe')return {subscriptionId:'queue-sub'};
      if(method==='attachment/create')return {attachment:fixtureAttachment,uploadTarget:'fake-upload'};
      if(method==='attachment/complete')return {attachment:fixtureAttachment};
      if(method==='turn/start')return {turn:{...fixturePhoto,idempotencyKey:params.idempotencyKey}};
      if(method==='turn/cancel')return {turn:{id:params.turnId,status:'canceled'}};
      return {};
    };
    connectionControl.onIdentity({server:{hostId:'host_fixture'},principal:{subject:'dev_fixture'}});
    connectionReady=true;ws={readyState:1};serverCapabilities={attachments:true};sessions=[fixtureSession];
    window.queueFixtureReady=true;
  `;
  const file=join(directory,'queue-previews.html');
  writeFileSync(file,html.replace('void restoreDesktopConnection();',()=>fixture));
  const select=async()=>{
    for(let i=0;i<80&&!await evaluate('!!window.queueFixtureReady');i++)await settle();
    assert.ok(await evaluate('!!window.queueFixtureReady'),'queue fixture loaded');
    await evaluate('selectSession(fixtureSession)');
    await settle();
  };
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await call('Page.navigate',{url:pathToFileURL(file).href});
  await select();
  await evaluate(`(async()=>{
    const canvas=document.createElement('canvas');canvas.width=480;canvas.height=240;
    const context=canvas.getContext('2d');context.fillStyle='#347abc';context.fillRect(0,0,480,240);
    const png=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    await uploadFiles([new File([png],fixtureAttachment.name,{type:'image/png'})]);
    const prompt=$('#prompt');prompt.value=fixturePhoto.queuedInput.text;prompt.dispatchEvent(new Event('input',{bubbles:true}));
    $('#send').click();
  })()`);
  for(let i=0;i<80&&!await evaluate('!!fixtureStored()');i++)await settle();
  assert.ok(await evaluate(`fixtureThumb()?.src.startsWith('blob:')`),'use the original while available');
  assert.ok(await evaluate(`!!fixtureStored()&&!/private-|blob:|image\\/png/.test(fixtureStored())`),'persist only the thumbnail and IDs');
  await evaluate('window.queueFixtureReady=false');
  await call('Page.reload',{ignoreCache:true});
  await select();
  await evaluate('fixtureThumb().decode()');
  assert.deepEqual(await evaluate(`[fixtureThumb().src.startsWith('data:image/jpeg;base64,'),fixtureThumb().naturalWidth,fixtureThumb().naturalHeight]`),[true,96,48]);
  await evaluate(`handleSessionEvent({scope:'session',sessionId:fixtureSession.id,kind:'session.changed',payload:{queuedTurns:[fixturePeer,fixturePhoto].map(({id,status})=>({id,status}))}})`);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('#queueStack [data-turn-id]')].map(row=>[row.dataset.turnId,!!row.querySelector('img')])`),[['turn_peer',false],['turn_photo',true]]);
  await evaluate(`$('#queueStack [data-turn-id="turn_photo"] .composer-queued-prompt-remove').click()`);
  await settle();
  assert.ok(await evaluate('!fixtureThumb()&&!fixtureStored()'),'confirmed cancellation clears the saved thumbnail');
}
