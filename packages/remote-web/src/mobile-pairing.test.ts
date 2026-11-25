import { describe, expect, it, vi } from 'vitest';
import { mobileClientHtml } from './mobile-client.js';
const html = mobileClientHtml({ appVersion: 'test', subprotocol: 'racp.v1' });
const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
function section(start:string,end:string){return script.slice(script.indexOf(start),script.indexOf(end,script.indexOf(start)));}
const parse = new Function('location', `${section('function pairingTokenFromInput(','async function pairFromToken(')};return pairingTokenFromInput;`)({ origin: 'http://192.168.1.2:5000' });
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
 for(const mode of ['lan','relay'])it(`submits ${mode} pairing once and closes only after connection succeeds`,async()=>{
  const button={disabled:false,textContent:''},connect=vi.fn(async()=>{}),close=vi.fn(),fetcher=vi.fn(async()=>({ok:true})),claim=vi.fn(async()=>true);
  const api=new Function('$','fetch','connect','closePairingDialog','claimRelayFromHash','TRANSPORT_MODE',`
   let pairingBusy=false;const setPairMessage=()=>{},stopPairingScan=()=>{},showToast=()=>{},history={replaceState:()=>{}},location={pathname:'/'};
   const pairingRelayHash=value=>value;
   ${section('async function pairFromToken(','let pairingScanner=')}
   return pairFromToken;
  `)((id:string)=>id==='#label'?{value:''}:button,fetcher,connect,close,claim,mode);
  await api('ppt1.example');expect(connect).toHaveBeenCalledOnce();expect(close).toHaveBeenCalledOnce();expect(button.disabled).toBe(false);
  expect(mode==='lan'?fetcher:claim).toHaveBeenCalledOnce();expect(mode==='lan'?claim:fetcher).not.toHaveBeenCalled();
 });
});
