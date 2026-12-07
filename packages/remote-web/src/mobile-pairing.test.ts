import { describe, expect, it, vi } from 'vitest';
import { mobileClientHtml } from './mobile-client.js';
const html = mobileClientHtml({ appVersion: 'test', subprotocol: 'racp.v1' });
const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
function section(start:string,end:string){return script.slice(script.indexOf(start),script.indexOf(end,script.indexOf(start)));}
const parse = new Function('location', `${section('function pairingTokenFromInput(','async function pairFromToken(')};return pairingTokenFromInput;`)({ origin: 'http://192.168.1.2:5000' });
it('offers short-code entry only for the LAN bootstrap',()=>{
 expect(html).toContain('输入桌面端显示的六位短码');
 expect(html).toContain('placeholder="例如：我的 iPhone 12 Pro Max"');
 expect(html).toContain('aria-describedby="deviceNameHelp"');
 expect(html).toContain('iPhone 浏览器不提供具体机型');
 const relayHtml=mobileClientHtml({appVersion:'test',subprotocol:'racp.v1',mode:'relay'});
 expect(relayHtml).toContain('placeholder="粘贴完整的公网配对链接"');
 expect(relayHtml).not.toContain('六位短码');
});
function scanHarness(){
 const nodes:any={};
 for(const id of ['pair','pairVideo','pairStopScan','token','pairBtn','pairLiveScan','pairScanHelp'])nodes['#'+id]={hidden:false,open:true,value:'',focus:vi.fn(),showModal(){this.open=true},close(){this.open=false}};
 const scanner={supportsCamera:()=>false,stop:vi.fn(),readFile:vi.fn(),start:vi.fn()};
 const message=vi.fn();
 const api=new Function('$','AsterDeskSidebar','setPairMessage','location',`
  let pairingScanner=null,pairingScanGeneration=0,pairingFocus=null,pairingBusy=false;
  const TRANSPORT_MODE='lan',document={activeElement:null},closeChatSheet=()=>{};
  ${section('function pairingTokenFromInput(','async function pairFromToken(')}
  ${section('function getPairingScanner(','function bindPairingDialog(')}
  return {scanPairingFile,stopPairingScan,openPairingDialog,acceptPairingScan,startPairingCamera};
 `)((id:string)=>nodes[id],{createPairingScanner:()=>scanner},message,{origin:'http://192.168.1.2:5000'});
 return {api,nodes,scanner,message};
}
function linkHarness({token='ppt1.camera-test',connectErrors=[],pairOk=true,mode='lan',handoff}:{token?:string;connectErrors?:Error[];pairOk?:boolean;mode?:string;handoff?:{content:string;dataset:{expiresAt:string}}}={}){
 const nodes:any={'#token':{value:''},'#label':{value:''},'#pairBtn':{disabled:false,textContent:''}};
 const history={replaceState:vi.fn()},message=vi.fn(),close=vi.fn(),open=vi.fn(),view=vi.fn(),claim=vi.fn();
 const connect=vi.fn(async()=>{const error=connectErrors.shift();if(error)throw error});
 const fetcher=vi.fn(async()=>({ok:pairOk,text:async()=> 'invalid or expired pairing token'}));
 const location={search:token?'?pair='+encodeURIComponent(token):'',pathname:'/'};
 history.replaceState.mockImplementation((_state:unknown,_title:string,url:string)=>{location.search=new URL(url,'http://fixture.test').search});
 const timers=vi.fn();
 const api=new Function('$','connect','fetch','history','setPairMessage','closePairingDialog','openPairingDialog','setView','claimRelayFromHash','TRANSPORT_MODE','location','document','setTimeout',`
  let pairingBusy=false;const stopPairingScan=()=>{},showToast=()=>{},renderDisconnectedHome=()=>{};
  const pairingRelayHash=value=>value;
  ${section('function finishLanBootstrap(){','async function pairFromToken(')}
  ${section('async function pairFromToken(','let pairingScanner=')}
  ${section('async function restoreDesktopConnection(){','/* ---------- 三屏视图')}
  return {restoreDesktopConnection,pairFromToken};
 `)((id:string)=>nodes[id],connect,fetcher,history,message,close,open,view,claim,mode,location,{querySelector:()=>handoff},timers);
 return {api,nodes,connect,fetcher,history,message,close,open,view,claim,timers,location};
}
describe('mobile pairing input', () => {
 it('accepts a pairing code or a link from the current desktop', () => {
  expect(parse(' ppt1.example ')).toBe('ppt1.example');
  expect(parse('http://192.168.1.2:5000/?pair=ppt1.example')).toBe('ppt1.example');
 });
 it('rejects another desktop origin and links without a pairing code', () => {
  expect(() => parse('http://192.168.1.3:5000/?pair=ppt1.example')).toThrow('当前桌面地址不同');
  expect(() => parse('http://192.168.1.2:5000/')).toThrow('没有配对码');
 });
 it('starts in the visible message/settings shell, with pairing only in a closed dialog',()=>{
  expect(html).toContain('<section id="app" class="workspace" data-view="list">');
  expect(html).toContain('<dialog id="pair" class="pair-dialog"');
  expect(html).not.toMatch(/<dialog id="pair"[^>]*\sopen(?:\s|>)/);
  expect(script).toContain("bindPairingDialog();setView('list');renderDisconnectedHome();void restoreDesktopConnection()");
  expect(script).toContain("pair.onclick=openPairingDialog");
  expect(section('async function connect(){','async function selectSession(')).not.toContain("$('#pair').hidden");
 });
 it('offers separate photo and gallery pickers, with no image upload',()=>{
  expect(html).toContain('id="pairPhotoInput" type="file" accept="image/*" capture="environment"');
  expect(html).toContain('id="pairImageInput" type="file" accept="image/*" hidden');
  expect(section('async function scanPairingFile(','async function startPairingCamera(')).not.toContain('fetch(');
 });
 it('gates live camera scanning and fills a decoded URL without submitting it',async()=>{
  const h=scanHarness();h.api.openPairingDialog();expect(h.nodes['#pairLiveScan'].hidden).toBe(true);
  h.scanner.readFile.mockResolvedValue('http://192.168.1.2:5000/?pair=ppt1.example');
  await h.api.scanPairingFile({});
  expect(h.nodes['#token'].value).toBe('http://192.168.1.2:5000/?pair=ppt1.example');
  expect(h.message).toHaveBeenLastCalledWith('二维码已识别，点击“连接桌面”完成配对。','success');
  expect(h.scanner.start).not.toHaveBeenCalled();
 });
 it('ignores a delayed image result after the dialog is closed',async()=>{
  const h=scanHarness();let done!:(value:string)=>void;
  h.scanner.readFile.mockImplementation(()=>new Promise(resolve=>{done=resolve}));
  const pending=h.api.scanPairingFile({});h.api.stopPairingScan();h.nodes['#pair'].open=false;
  done('http://192.168.1.2:5000/?pair=ppt1.example');await pending;
  expect(h.nodes['#token'].value).toBe('');expect(h.scanner.stop).toHaveBeenCalled();
 });
 it('rejects a scanned link for another desktop before filling it',async()=>{
  const h=scanHarness();h.scanner.readFile.mockResolvedValue('http://other.local/?pair=ppt1.example');
  await h.api.scanPairingFile({});expect(h.nodes['#token'].value).toBe('');
  expect(h.message.mock.calls.at(-1)?.[1]).toBe('error');
 });
 it('accepts a relay hash only on this origin with both required fields',()=>{
  const parseRelay=new Function('location',`${section('function pairingRelayHash(','function stopPairingScan(')}return pairingRelayHash;`)({origin:'https://relay.example'});
  expect(parseRelay('https://relay.example/#pair=one&pk=two')).toBe('#pair=one&pk=two');
  expect(()=>parseRelay('https://elsewhere.example/#pair=one&pk=two')).toThrow('当前桌面地址不同');
  expect(()=>parseRelay('https://relay.example/#pair=one')).toThrow('完整的公网配对链接');
 });
 it('prefills a camera-opened link until cookie authentication succeeds, without creating another device',async()=>{
  const h=linkHarness();
  h.connect.mockImplementationOnce(async()=>{expect(h.nodes['#token'].value).toBe('ppt1.camera-test');expect(h.history.replaceState).not.toHaveBeenCalled()});
  await h.api.restoreDesktopConnection();
  expect(h.fetcher).not.toHaveBeenCalled();expect(h.history.replaceState).toHaveBeenCalledOnce();
  expect(h.nodes['#token'].value).toBe('');expect(h.open).not.toHaveBeenCalled();
 });
 it('replaces a camera invite with its bounded transfer and removes it at the deadline',async()=>{
  const id='h'.repeat(43);
  const h=linkHarness({handoff:{content:id,dataset:{expiresAt:String(Date.now()+60_000)}}});
  await h.api.restoreDesktopConnection();
  expect(h.history.replaceState).toHaveBeenLastCalledWith(null,'/','/?handoff='+id);
  expect(h.fetcher).not.toHaveBeenCalled();expect(h.timers).toHaveBeenCalledOnce();
  expect(h.timers.mock.calls[0][1]).toBeLessThanOrEqual(60_000);
  h.timers.mock.calls[0][0]();
  expect(h.history.replaceState).toHaveBeenLastCalledWith(null,'/','/');
 });
 it('never retains an expired transfer or reusable invitation in the URL',async()=>{
  const h=linkHarness({handoff:{content:'h'.repeat(43),dataset:{expiresAt:String(Date.now()-1)}}});
  await h.api.restoreDesktopConnection();
  expect(h.history.replaceState).toHaveBeenLastCalledWith(null,'/','/');expect(h.timers).not.toHaveBeenCalled();
 });
 it('does not let transfer expiry replace a later navigation',async()=>{
  const h=linkHarness({handoff:{content:'h'.repeat(43),dataset:{expiresAt:String(Date.now()+60_000)}}});
  await h.api.restoreDesktopConnection();
  h.location.search='?handoff=another-navigation';h.history.replaceState.mockClear();
  h.timers.mock.calls[0][0]();expect(h.history.replaceState).not.toHaveBeenCalled();
 });
 it('automatically exchanges the camera link once if the initial cookie connection fails auth',async()=>{
  const h=linkHarness({connectErrors:[Object.assign(new Error('no device cookie'),{code:'DEVICE_AUTH_REQUIRED'})]});
  await h.api.restoreDesktopConnection();
  expect(h.connect).toHaveBeenCalledTimes(2);expect(h.fetcher).toHaveBeenCalledOnce();
  expect(h.fetcher).toHaveBeenCalledWith('/pair',expect.objectContaining({method:'POST',credentials:'same-origin',body:JSON.stringify({token:'ppt1.camera-test',label:''})}));
  expect(h.close).toHaveBeenCalledOnce();expect(h.open).not.toHaveBeenCalled();expect(h.history.replaceState).toHaveBeenCalledOnce();
 });
 it('keeps an invalid camera invitation visible for correction instead of leaving a disconnected home',async()=>{
  const h=linkHarness({connectErrors:[Object.assign(new Error('no device cookie'),{code:'DEVICE_AUTH_REQUIRED'})],pairOk:false});
  await h.api.restoreDesktopConnection();
  expect(h.fetcher).toHaveBeenCalledOnce();expect(h.connect).toHaveBeenCalledOnce();expect(h.close).not.toHaveBeenCalled();
  expect(h.nodes['#token'].value).toBe('ppt1.camera-test');expect(h.history.replaceState).not.toHaveBeenCalled();
  expect(h.message).toHaveBeenLastCalledWith('invalid or expired pairing token','error');
  expect(h.view).toHaveBeenCalledWith('settings');expect(h.open).toHaveBeenCalledOnce();
 });
 it('does not erase the camera invitation when the paired socket also fails',async()=>{
  const h=linkHarness({connectErrors:[Object.assign(new Error('first connection failed'),{code:'DEVICE_AUTH_REQUIRED'}),new Error('retry failed')]});
  await h.api.restoreDesktopConnection();
  expect(h.connect).toHaveBeenCalledTimes(2);expect(h.fetcher).toHaveBeenCalledOnce();expect(h.close).not.toHaveBeenCalled();
  expect(h.history.replaceState).not.toHaveBeenCalled();expect(h.nodes['#token'].value).toBe('ppt1.camera-test');
  expect(h.open).toHaveBeenCalledOnce();expect(h.message).toHaveBeenLastCalledWith('retry failed','error');
 });
 it('does not re-pair or pop the pairing dialog on a transient handshake timeout from a camera link',async()=>{
  const h=linkHarness({connectErrors:[new Error('建立桌面连接超时（WebSocket 握手未完成）')]});
  await h.api.restoreDesktopConnection();
  expect(h.connect).toHaveBeenCalledOnce();expect(h.fetcher).not.toHaveBeenCalled();
  expect(h.open).not.toHaveBeenCalled();expect(h.view).not.toHaveBeenCalled();
  expect(h.message).toHaveBeenLastCalledWith('连接失败：建立桌面连接超时（WebSocket 握手未完成）','error');
 });
 it('does not auto-pair an ordinary home visit without an invitation',async()=>{
  const h=linkHarness({token:'',connectErrors:[new Error('offline')]});
  await h.api.restoreDesktopConnection();
  expect(h.connect).toHaveBeenCalledOnce();expect(h.fetcher).not.toHaveBeenCalled();expect(h.open).not.toHaveBeenCalled();
 });
 it('leaves the encrypted relay claim flow unchanged',async()=>{
  const h=linkHarness({mode:'relay'});await h.api.restoreDesktopConnection();
  expect(h.claim).toHaveBeenCalledOnce();expect(h.connect).toHaveBeenCalledOnce();expect(h.fetcher).not.toHaveBeenCalled();expect(h.nodes['#token'].value).toBe('');
 });
 for(const [mode,input,expected] of [['lan','ppt1.example',{token:'ppt1.example',label:''}],['lan','１２３ ４５６',{code:'123456',label:''}],['relay','ppt1.example',null]] as const)it(`submits ${mode} ${input} once and closes only after connection succeeds`,async()=>{
  const button={disabled:false,textContent:''},connect=vi.fn(async()=>{}),close=vi.fn(),fetcher=vi.fn(async()=>({ok:true})),claim=vi.fn(async()=>true);
  const api=new Function('$','fetch','connect','closePairingDialog','claimRelayFromHash','TRANSPORT_MODE',`
   let pairingBusy=false;const setPairMessage=()=>{},stopPairingScan=()=>{},showToast=()=>{},history={replaceState:()=>{}},location={pathname:'/'};
   const pairingRelayHash=value=>value;
   ${section('async function pairFromToken(','let pairingScanner=')}
   return pairFromToken;
  `)((id:string)=>id==='#label'?{value:''}:button,fetcher,connect,close,claim,mode);
  await api(input);expect(connect).toHaveBeenCalledOnce();expect(close).toHaveBeenCalledOnce();expect(button.disabled).toBe(false);
  if(expected)expect(fetcher).toHaveBeenCalledWith('/pair',expect.objectContaining({body:JSON.stringify(expected)}));
  expect(mode==='lan'?fetcher:claim).toHaveBeenCalledOnce();expect(mode==='lan'?claim:fetcher).not.toHaveBeenCalled();
 });
});
