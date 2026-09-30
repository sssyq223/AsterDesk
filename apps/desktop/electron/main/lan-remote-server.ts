import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { createHostOperations, type HostRpc } from "@asterdesk/host-runtime";
import { DeviceTokenAuthenticator, RacpServer, bindRacpWebSocket, cookieToken, type WsBinding } from "@asterdesk/racp";
import { APP_VERSION, RACP_WS_SUBPROTOCOL, type RacpRole } from "@asterdesk/shared";
import type { AgentHostBridge } from "./agent-host-bridge";
import { LanCredentialStore, loadOrCreateLanHostId } from "./lan-remote-credentials";

const COOKIE_NAME = "asterdesk_device";
const PAIRING_LIFETIME_MS = 10 * 60 * 1000;
const MOBILE_CLIENT = `<!doctype html>
<html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#101114"><meta name="apple-mobile-web-app-capable" content="yes"><link rel="manifest" href="/manifest.webmanifest"><title>AsterDesk · LAN</title>
<style>
:root{color-scheme:dark;font:15px system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;background:#0d0f14;color:#f5f6fb;--surface:#171a22;--surface-2:#1d2130;--line:#2b3040;--muted:#969daf;--accent:#7180f4;--accent-soft:#222a4f;--success:#6bd69b;--danger:#ff9292}*{box-sizing:border-box}html{min-height:100%;background:#0d0f14}body{margin:0;min-height:100vh;min-height:100dvh;background:radial-gradient(circle at 50% -14%,#28345e 0,#141722 30%,#0d0f14 62%);-webkit-tap-highlight-color:transparent}button,input,textarea{font:inherit}button{touch-action:manipulation}main{width:min(100%,720px);margin:auto;padding:calc(10px + env(safe-area-inset-top)) 14px calc(34px + env(safe-area-inset-bottom))}.app-header{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;min-height:58px;margin:0 -4px 10px;padding:8px 4px;background:linear-gradient(#121621f2,#121621d9 72%,transparent);backdrop-filter:blur(18px)}.brand{display:flex;align-items:center;gap:9px;font-size:18px;font-weight:780;letter-spacing:.01em}.brand-mark{display:grid;place-items:center;width:28px;height:28px;border:1px solid #5663aa;border-radius:9px;background:linear-gradient(145deg,#7584ff,#434d9c);box-shadow:0 7px 20px #5968de42;color:white;font-size:16px}.status{display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:5px 10px;border:1px solid #39415e;border-radius:10px;background:#1d2335;color:#aeb8d8;font-size:12px}.status:before{content:"";width:6px;height:6px;border-radius:50%;background:#8e97ad}.status.connected{color:#c8f7dc;border-color:#315b49;background:#183126}.status.connected:before{background:var(--success);box-shadow:0 0 0 3px #6bd69b20}.status.connecting:before{background:#e4bb66}.card{margin:12px 0;padding:16px;border:1px solid var(--line);border-radius:18px;background:linear-gradient(155deg,#191c25,#151820);box-shadow:0 18px 48px #00000030}h1,h2,p{margin:0}h1{font-size:23px;line-height:1.3}h2{font-size:17px}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.muted{margin-top:8px;color:var(--muted);font-size:13px;line-height:1.55}.error,.success{margin-top:10px;font-size:13px}.error{color:var(--danger)}.success{color:var(--success)}input,textarea{width:100%;margin:6px 0;padding:12px 13px;border:1px solid #353b4d;border-radius:12px;outline:none;background:#10131a;color:#f5f6fb;transition:border-color .16s,box-shadow .16s}input:focus,textarea:focus{border-color:#6978dc;box-shadow:0 0 0 3px #6978dc24}button{min-height:40px;padding:9px 14px;border:1px solid #7180f4;border-radius:12px;background:#6473e8;color:white;font-weight:680;cursor:pointer}button:disabled{cursor:wait;opacity:.58}button.secondary{border-color:#3c4359;background:#232837;color:#e8eaf2}button.ghost{min-height:34px;padding:6px 11px;border-color:#343a4b;background:#1d212c;color:#d4d8e4}.pair-action{width:100%;margin-top:6px}.session-list{display:grid;gap:8px;list-style:none;padding:0;margin:0}.session{display:grid;grid-template-columns:10px minmax(0,1fr) 22px;align-items:center;gap:11px;min-height:68px;padding:11px 12px;border:1px solid transparent;border-radius:14px;background:#11141b;cursor:pointer;transition:background .16s,border-color .16s,transform .16s}.session:active{transform:scale(.992)}.session:hover{background:#1b1f2a}.session.active{border-color:#5361ad;background:linear-gradient(135deg,#23294a,#1b2035)}.session-copy{min-width:0}.session b{display:block;overflow:hidden;color:#eef0f7;font-size:15px;line-height:1.35;text-overflow:ellipsis;white-space:nowrap}.session small{display:block;margin-top:5px;color:#8f97aa;font-size:12px}.dot{width:8px;height:8px;border-radius:50%;background:var(--success);box-shadow:0 0 0 3px #6bd69b14}.chevron{color:#697188;font-size:21px;line-height:1}.empty{padding:26px 12px;text-align:center;color:var(--muted);font-size:13px}.detail-card{scroll-margin-top:78px}.detail-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.timeline{min-height:210px;max-height:48vh;overflow:auto;padding:14px;border:1px solid #242938;border-radius:14px;background:#0f1218;color:#d9ddeb;line-height:1.62;white-space:pre-wrap}.timeline.placeholder{display:grid;place-items:center;text-align:center;color:#81899b}.composer{position:fixed;z-index:10;left:50%;bottom:0;width:min(100%,720px);transform:translateX(-50%);padding:10px 14px calc(10px + env(safe-area-inset-bottom));border-top:1px solid #2b3040;background:#11141bea;backdrop-filter:blur(20px)}.composer-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:end;gap:8px}.composer textarea{min-height:42px;max-height:112px;margin:0;resize:none}.composer-row button{height:42px;min-height:42px;padding-inline:13px}.with-composer{padding-bottom:calc(92px + env(safe-area-inset-bottom))}@media(max-width:420px){main{padding-inline:10px}.card{padding:13px;border-radius:16px}.app-header{margin-inline:0}.composer{padding-inline:10px}.composer-row{grid-template-columns:minmax(0,1fr) 52px 52px}.composer-row button{padding-inline:6px}.brand{font-size:17px}}@media(min-width:680px){main{padding-top:18px}.composer{bottom:14px;border:1px solid #2b3040;border-radius:18px;box-shadow:0 18px 48px #0008}.with-composer{padding-bottom:110px}}
</style>
<main id="main"><header class="app-header"><div class="brand"><span class="brand-mark">✦</span><span>AsterDesk</span></div><span class="status" id="status">未连接</span></header>
<section id="pair" class="card"><h1>连接桌面工作台</h1><p class="muted">扫描桌面端生成的二维码即可安全配对。配对信息只会在你的局域网内传输。</p><input id="token" autocomplete="one-time-code" placeholder="备用：输入配对码"><input id="label" placeholder="设备名称（可选）" value="手机"><button id="pairBtn" class="pair-action">配对并继续</button><p id="pairMsg" class="muted">正在等待二维码配对…</p></section>
<section id="app" hidden><div class="card"><div class="section-head"><div><h2>会话</h2><p class="muted">选择一个会话继续工作</p></div><button id="refresh" class="ghost">刷新</button></div><ul id="sessions" class="session-list"></ul></div><div id="detail" class="card detail-card"><div class="section-head"><h2 id="sessionTitle" class="detail-title">选择一个会话</h2></div><div id="chat" class="timeline placeholder">选择上方会话后，消息和运行状态会显示在这里。</div></div></section>
<div id="composer" class="composer" hidden><div class="composer-row"><textarea id="prompt" rows="1" placeholder="发送消息给 AsterDesk"></textarea><button id="stop" class="secondary">停止</button><button id="send">发送</button></div></div>
<script>
let id=1,ws=null,current=null,pending=new Map(),reconnectTimer=null;
const $=s=>document.querySelector(s);
function setMessage(text,kind=''){const el=$('#pairMsg');el.textContent=text;el.className=kind}
function setStatus(text,kind=''){const el=$('#status');el.textContent=text;el.className='status'+(kind?' '+kind:'')}
function statusLabel(value){return value==='running'?'运行中':value==='waiting_approval'?'等待审批':value==='waiting_input'?'等待输入':value==='queued'?'排队中':value==='error'?'出错':value==='idle'?'就绪':value||'就绪'}
function messageText(value){if(typeof value==='string')return value;if(Array.isArray(value))return value.map(messageText).filter(Boolean).join('\\n');if(!value||typeof value!=='object')return '';if(typeof value.text==='string')return value.text;if(typeof value.content==='string')return value.content;if(value.content!==undefined)return messageText(value.content);if(value.message!==undefined)return messageText(value.message);return ''}
function renderHistory(items){const chat=$('#chat');const messages=(items||[]).map(item=>messageText(item?.content)).filter(Boolean);chat.className=messages.length?'timeline':'timeline placeholder';chat.textContent=messages.join('\\n\\n')||'当前会话还没有可显示的历史消息。';chat.scrollTop=chat.scrollHeight}
function rpc(socket,method,params={}){return new Promise((resolve,reject)=>{if(socket.readyState!==WebSocket.OPEN)return reject(new Error('连接尚未就绪'));const n=id++;pending.set(n,{resolve,reject,socket});socket.send(JSON.stringify({jsonrpc:'2.0',id:n,method,params}))})}
function call(method,params={}){if(!ws)return Promise.reject(new Error('尚未连接'));return rpc(ws,method,params)}
function rejectSocketPending(socket,reason){for(const [key,value] of pending){if(value.socket===socket){pending.delete(key);value.reject(reason)}}}
async function connect(){
  if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null}
  if(ws&&ws.readyState<2)ws.close();
  const socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/v1/racp/ws','${RACP_WS_SUBPROTOCOL}');
  ws=socket;setStatus('连接中','connecting');
  return new Promise((resolve,reject)=>{
    let settled=false;
    const fail=error=>{if(settled)return;settled=true;reject(error instanceof Error?error:new Error(String(error)))};
    socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);if(p.socket===socket){pending.delete(m.id);m.error?p.reject(new Error(m.error.message||JSON.stringify(m.error))):p.resolve(m.result)}}if(m.id&&m.method==='approval/request'){const p=m.params||{};const ok=window.confirm((p.title||'需要审批')+'\\n'+(p.summary||''));socket.send(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{approvalId:p.id,decision:ok?'allow-once':'deny',context:{requestId:'mobile-approval-'+Date.now()}}}))}if(m.id&&m.method==='input/request'){const p=m.params||{};const answers=(p.questions||[]).map(q=>{const v=window.prompt(q.question,'');return v===null?null:[v]});socket.send(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{inputId:p.id,answers,context:{requestId:'mobile-input-'+Date.now()}}}))}if(m.method==='session/event'){const x=m.params;const text=messageText(x?.payload?.item?.content);if(x?.sessionId===current&&text){const chat=$('#chat');chat.className='timeline';chat.textContent+=(chat.textContent?'\\n\\n':'')+text;chat.scrollTop=chat.scrollHeight}}};
    socket.onerror=()=>fail(new Error('无法建立桌面连接'));
    socket.onclose=()=>{rejectSocketPending(socket,new Error('连接已断开'));if(ws!==socket)return;setStatus('已断开');fail(new Error('桌面连接被关闭'));if($('#pair').hidden)reconnectTimer=setTimeout(()=>void connect().catch(()=>{}),1500)};
    socket.onopen=async()=>{try{await rpc(socket,'connection/initialize',{protocolVersion:'1.0',client:{name:'asterdesk-lan-mobile',version:'${APP_VERSION}'},bindings:['RACP-WS'],capabilities:{eventReplay:true,approvals:true,inputRequests:true,turnQueue:true,hostEvents:true,history:true}});socket.send(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}));if(ws!==socket)return;setStatus('已连接','connected');$('#pair').hidden=true;$('#app').hidden=false;await refresh();if(!settled){settled=true;resolve()}}catch(error){setStatus('未配对');fail(error);socket.close()}};
  })
}
async function selectSession(session,element){current=session.id;for(const row of document.querySelectorAll('.session'))row.classList.toggle('active',row===element);$('#sessionTitle').textContent=session.title||session.id;const chat=$('#chat');chat.className='timeline placeholder';chat.textContent='正在加载历史对话…';try{const attached=await call('session/attach',{sessionId:session.id,includeSnapshot:true});await call('events/subscribe',{scope:'session',sessionId:session.id});renderHistory(attached.snapshot?.items||[]);$('#composer').hidden=false;$('#main').classList.add('with-composer');$('#detail').scrollIntoView({behavior:'smooth',block:'start'})}catch(error){chat.className='timeline placeholder';chat.textContent=error instanceof Error?error.message:String(error)}}
async function refresh(){const result=await call('session/list');const el=$('#sessions');el.innerHTML='';const sessions=result.sessions||[];if(!sessions.length){const empty=document.createElement('li');empty.className='empty';empty.textContent='桌面端还没有会话';el.appendChild(empty);return}for(const session of sessions){const li=document.createElement('li');li.className='session'+(session.id===current?' active':'');li.innerHTML='<i class="dot"></i><div class="session-copy"><b></b><small></small></div><span class="chevron">›</span>';li.querySelector('b').textContent=session.title||'未命名会话';li.querySelector('small').textContent=statusLabel(session.status);li.onclick=()=>void selectSession(session,li);el.appendChild(li)}}
async function pairFromToken(token){const button=$('#pairBtn');if(!token)return setMessage('请输入配对码或重新扫描二维码','error');button.disabled=true;button.textContent='正在配对…';setMessage('正在验证配对信息…');try{const r=await fetch('/pair',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({token,label:$('#label').value})});if(!r.ok)throw new Error(await r.text());history.replaceState(null,'/',location.pathname);setMessage('配对成功，正在连接桌面…','success');await connect();setMessage('已连接','success')}catch(e){setMessage(e instanceof Error?e.message:String(e),'error')}finally{button.disabled=false;button.textContent='配对并继续'}}
$('#pairBtn').onclick=()=>void pairFromToken($('#token').value.trim());
const queryToken=new URLSearchParams(location.search).get('pair');
if(queryToken){$('#token').value=queryToken;history.replaceState(null,'/',location.pathname);setMessage('二维码配对成功，正在连接桌面…','success');void connect().then(()=>setMessage('已连接','success')).catch(error=>setMessage('连接失败：'+error.message,'error'))}else{void connect().catch(error=>setMessage('连接失败：'+error.message,'error'))}
$('#refresh').onclick=()=>void refresh();
$('#send').onclick=async()=>{if(!current)return setMessage('请先选择会话','error');const text=$('#prompt').value.trim();if(!text)return;await call('turn/start',{sessionId:current,admission:'queue',input:{text},context:{requestId:'mobile-'+Date.now()}});$('#prompt').value=''};
$('#stop').onclick=async()=>{if(current){const s=await call('session/get',{sessionId:current});if(s.session?.activeTurnId)await call('turn/interrupt',{turnId:s.session.activeTurnId})}};
</script></main>`;

type Log = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

export type LanRemoteServer = {
  address: { host: string; port: number };
  addresses: string[];
  pairing: { token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[] };
  issuePairing(options?: {
    pairingLifetimeMs: number | null;
    deviceLifetimeMs: number | null;
    roles?: RacpRole[];
  }): Promise<{ token: string; expiresAt?: string; deviceExpiresAt?: string; url: string }>;
  listDevices(): Promise<Array<{ deviceId: string; label: string; roles: RacpRole[]; createdAt: string; lastSeenAt?: string; expiresAt?: string; revokedAt?: string }>>;
  revokeDevice(deviceId: string): Promise<boolean>;
  stop(): Promise<void>;
};

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(body);
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > 16 * 1024) throw new Error("request body too large");
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function bridgeOperations(bridge: AgentHostBridge, revokeDevice: (deviceId: string) => Promise<boolean>) {
  return createHostOperations({
    getHost: bridge.getHost as () => HostRpc | null,
    runtime: {
      isBusy: bridge.isSessionBusy ?? (() => false),
      compact: (sessionId) => bridge.invoke(bridge.channels.agentCompact, [{ sessionId }]) as Promise<{ accepted: boolean }>,
    },
    revokeDevice,
  });
}

type LanAddressCandidate = { interfaceName: string; address: string };

const VIRTUAL_INTERFACE_PATTERN = /(wsl|hyper-v|vethernet|vmware|virtualbox|vbox|meta|wintun|tunnel|vpn|loopback|wi-fi direct|本地连接\*|蓝牙)/i;
const WIFI_INTERFACE_PATTERN = /(^|\b)(wlan|wi-?fi|wireless)(\b|$)/i;
const ETHERNET_INTERFACE_PATTERN = /(^|\b)(ethernet|以太网)(\b|$)/i;

function isPrivateIpv4(address: string): boolean {
  return address.startsWith("10.") || address.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

function preferredLanAddress(candidates: LanAddressCandidate[], fallback: string): string {
  const usable = candidates.filter((candidate) => isPrivateIpv4(candidate.address) && !VIRTUAL_INTERFACE_PATTERN.test(candidate.interfaceName));
  const wifi = usable.find((candidate) => WIFI_INTERFACE_PATTERN.test(candidate.interfaceName));
  if (wifi) return wifi.address;
  const ethernet = usable.find((candidate) => ETHERNET_INTERFACE_PATTERN.test(candidate.interfaceName));
  return ethernet?.address ?? usable[0]?.address ?? candidates.find((candidate) => isPrivateIpv4(candidate.address))?.address ?? candidates[0]?.address ?? fallback;
}

/** Start the opt-in LAN browser profile on the desktop's existing AgentHost. */
export async function startLanRemoteServer(options: { dataDir: string; bridge: AgentHostBridge; log: Log }): Promise<LanRemoteServer> {
  const store = new LanCredentialStore(options.dataDir);
  const authenticator = new DeviceTokenAuthenticator(store);
  const hostId = await loadOrCreateLanHostId(options.dataDir);
  const server = new RacpServer({
    agentHost: options.bridge.agentHost,
    operations: bridgeOperations(options.bridge, (deviceId) => store.revokeDevice(deviceId, new Date().toISOString())),
    authenticator,
    hostId,
    serverName: "asterdesk-desktop-lan",
    serverVersion: APP_VERSION,
    log: options.log,
  });
  const pairBrowser = async (request: IncomingMessage, tokenHash: string, label: string) => {
    const priorToken = cookieToken(request.headers.cookie, COOKIE_NAME);
    const priorAuth = await authenticator.authenticateToken(priorToken, "pairing-http-existing-device");
    const paired = await authenticator.pair(tokenHash, label);
    if (priorAuth?.kind === "device" && priorAuth.device.deviceId !== paired.deviceId) {
      await store.revokeDevice(priorAuth.device.deviceId, new Date().toISOString());
    }
    return paired;
  };
  let currentPairing: LanRemoteServer["pairing"] = { token: "", url: "", roles: ["owner"] };
  const host = process.env.ASTERDESK_LAN_REMOTE_HOST?.trim() || "0.0.0.0";
  const portValue = process.env.ASTERDESK_LAN_REMOTE_PORT?.trim();
  const port = portValue ? Number(portValue) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("ASTERDESK_LAN_REMOTE_PORT must be 0..65535");
  const binding: WsBinding = await bindRacpWebSocket({
    server,
    authenticator,
    host,
    port,
    allowNonLoopback: true,
    allowInsecureNonLoopback: true,
    cookieName: COOKIE_NAME,
    sameOriginOnly: true,
    handleHttpRequest: async (request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/") {
        const pairToken = url.searchParams.get("pair");
        if (pairToken) {
          try {
            const auth = await authenticator.authenticateToken(pairToken, "pairing-http");
            if (!auth || auth.kind !== "pairing") {
              const deviceCookie = request.headers.cookie ? cookieToken(request.headers.cookie, COOKIE_NAME) : null;
              const deviceAuth = await authenticator.authenticateToken(deviceCookie, "mobile-http");
              if (deviceAuth?.kind === "device") {
                response.statusCode = 200;
                response.setHeader("content-type", "text/html; charset=utf-8");
                response.setHeader("cache-control", "no-store");
                response.end(MOBILE_CLIENT);
                return true;
              }
              response.statusCode = 401;
              response.setHeader("content-type", "text/plain; charset=utf-8");
              response.setHeader("cache-control", "no-store");
              response.end("invalid or expired pairing token");
              return true;
            }
            const paired = await pairBrowser(request, auth.tokenHash, "mobile");
            await new Promise<void>((resolve) => setImmediate(resolve));
            response.setHeader("set-cookie", `${COOKIE_NAME}=${encodeURIComponent(paired.token)}; Path=/; HttpOnly; SameSite=Lax`);
            response.statusCode = 200;
            response.setHeader("content-type", "text/html; charset=utf-8");
            response.setHeader("cache-control", "no-store");
            response.end(MOBILE_CLIENT);
          } catch (error) {
            response.statusCode = 400;
            response.setHeader("content-type", "text/plain; charset=utf-8");
            response.setHeader("cache-control", "no-store");
            response.end(error instanceof Error ? error.message : String(error));
          }
          return true;
        }
        response.statusCode = 200;
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.end(MOBILE_CLIENT);
        return true;
      }
      if (request.method === "GET" && url.pathname === "/health") {
        json(response, 200, { ok: true, hostId });
        return true;
      }
      if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
        response.statusCode = 200;
        response.setHeader("content-type", "application/manifest+json");
        response.end(JSON.stringify({ name: "AsterDesk LAN Remote", short_name: "AsterDesk", start_url: "/", display: "standalone", theme_color: "#101114", background_color: "#101114" }));
        return true;
      }
      if (request.method === "POST" && url.pathname === "/pair") {
        try {
          const input = JSON.parse(await body(request)) as { token?: unknown; label?: unknown };
          const token = typeof input.token === "string" ? input.token.trim() : "";
          const auth = await authenticator.authenticateToken(token || null, "pairing-http");
          if (!auth || auth.kind !== "pairing") {
            json(response, 401, { error: "invalid or expired pairing token" });
            return true;
          }
          const paired = await pairBrowser(
            request,
            auth.tokenHash,
            typeof input.label === "string" ? input.label.trim() || "mobile" : "mobile",
          );
          response.setHeader("set-cookie", `${COOKIE_NAME}=${encodeURIComponent(paired.token)}; Path=/; HttpOnly; SameSite=Strict`);
          json(response, 200, { deviceId: paired.deviceId });
        } catch (error) {
          json(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return true;
      }
      return false;
    },
    log: options.log,
  });
  const connectionFile = join(options.dataDir, "lan-remote", "connection.json");
  const candidates = Object.entries(networkInterfaces()).flatMap(([interfaceName, entries]) =>
    (entries ?? [])
      .filter((entry) => !entry.internal && entry.family === "IPv4")
      .map((entry) => ({ interfaceName, address: entry.address })),
  );
  const addresses = candidates.map((candidate) => candidate.address);
  await mkdir(join(options.dataDir, "lan-remote"), { recursive: true, mode: 0o700 });
  await writeFile(connectionFile, `${JSON.stringify({ host: binding.address.host, addresses, port: binding.address.port }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  options.log("info", "LAN remote control listening", { host: binding.address.host, addresses, port: binding.address.port, pairingFile: connectionFile });
  const issuePairing = async (options: { pairingLifetimeMs: number | null; deviceLifetimeMs: number | null; roles?: RacpRole[] } = { pairingLifetimeMs: null, deviceLifetimeMs: null }) => {
    const issued = await authenticator.issuePairingToken(options.pairingLifetimeMs, {
      deviceLifetimeMs: options.deviceLifetimeMs,
      roles: options.roles,
    });
    const address = preferredLanAddress(candidates, binding.address.host);
    const url = `http://${address}:${binding.address.port}/?pair=${encodeURIComponent(issued.token)}`;
    currentPairing = { ...issued, url, roles: options.roles };
    return currentPairing;
  };
  return {
    address: binding.address,
    addresses,
    get pairing() { return currentPairing; },
    issuePairing: issuePairing as LanRemoteServer["issuePairing"],
    listDevices: () => store.listActiveDevices(),
    revokeDevice: (deviceId) => store.revokeDevice(deviceId, new Date().toISOString()),
    stop: async () => { server.close(); await binding.close(); },
  };
}
