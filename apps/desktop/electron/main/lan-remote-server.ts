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
:root{color-scheme:dark;font:16px system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#101114;color:#f1f3f5}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 50% -10%,#273052,#101114 42%);min-height:100vh}main{width:min(100%,760px);margin:auto;padding:env(safe-area-inset-top) 14px calc(76px + env(safe-area-inset-bottom));}.top{display:flex;align-items:center;justify-content:space-between;padding:14px 2px 10px}.brand{font-weight:750;letter-spacing:.02em}.status{font-size:12px;color:#aeb8d8;background:#20263c;border:1px solid #354064;border-radius:4px;padding:5px 9px}.card{background:#181a21;border:1px solid #2c3040;border-radius:12px;padding:16px;box-shadow:0 10px 30px #0003;margin:10px 0}h1,h2,p{margin:0 0 10px}h1{font-size:24px}h2{font-size:16px}.muted{color:#9ba1b3;font-size:13px}.error{color:#ff9292;font-size:13px}.success{color:#6bd69b;font-size:13px}input,button,textarea{font:inherit;color:inherit;background:#11141b;border:1px solid #3b4152;border-radius:7px;padding:11px}input,textarea{width:100%;margin:5px 0}button{cursor:pointer;background:#5867d9;border-color:#6877eb;font-weight:650}button:disabled{cursor:wait;opacity:.65}button.secondary{background:#242938;border-color:#3b4259}.session-list{list-style:none;padding:0;margin:8px 0}.session{display:flex;align-items:center;gap:10px;padding:12px 2px;border-top:1px solid #2b2e39;cursor:pointer}.session:first-child{border-top:0}.dot{width:8px;height:8px;border-radius:50%;background:#6bd69b;flex:0 0 auto}.session small{display:block;color:#8d94a8;margin-top:3px}.timeline{white-space:pre-wrap;min-height:210px;max-height:48vh;overflow:auto;background:#101217;border-radius:8px;padding:12px;color:#d9ddeb}.composer{position:fixed;left:50%;bottom:0;transform:translateX(-50%);width:min(100%,760px);padding:10px 14px calc(10px + env(safe-area-inset-bottom));background:#101114eF;backdrop-filter:blur(16px);border-top:1px solid #2b2e39}.composer-row{display:flex;gap:8px}.composer-row button{width:72px}.bottom{display:flex;justify-content:space-around;color:#8d94a8;font-size:12px;padding:8px 0}.bottom span{padding:3px 12px}.active{color:#dfe4ff}@media(min-width:680px){main{padding-top:20px}.composer{bottom:12px;border:1px solid #2b2e39;border-radius:10px}.bottom{display:none}}
</style>
<main><header class="top"><div class="brand">AsterDesk</div><span class="status" id="status">未连接</span></header>
<section id="pair" class="card"><h1>连接你的桌面工作台</h1><p class="muted">请从桌面端生成二维码后扫码。二维码会自动完成配对，无需手动输入。</p><input id="token" autocomplete="one-time-code" placeholder="备用：输入配对码"><input id="label" placeholder="设备名称（可选）" value="手机"><button id="pairBtn">配对并继续</button><p id="pairMsg">正在等待二维码配对…</p></section>
<section id="app" hidden><div class="card"><div class="top" style="padding:0 0 4px"><h2>会话</h2><button id="refresh" class="secondary">刷新</button></div><ul id="sessions" class="session-list"></ul></div><div class="card"><h2 id="sessionTitle">选择一个会话</h2><div id="chat" class="timeline">选择会话后，手机端的消息和运行状态会显示在这里。</div></div></section>
<nav class="bottom"><span class="active">会话</span><span>审批</span><span>设置</span></nav>
<div id="composer" class="composer" hidden><div class="composer-row"><textarea id="prompt" rows="1" placeholder="发送消息给 AsterDesk"></textarea><button id="stop" class="secondary">停止</button><button id="send">发送</button></div></div>
<script>
let id=1,ws=null,current=null,pending=new Map(),reconnectTimer=null;
const $=s=>document.querySelector(s);
function setMessage(text,kind=''){const el=$('#pairMsg');el.textContent=text;el.className=kind}
function rpc(socket,method,params={}){return new Promise((resolve,reject)=>{if(socket.readyState!==WebSocket.OPEN)return reject(new Error('连接尚未就绪'));const n=id++;pending.set(n,{resolve,reject,socket});socket.send(JSON.stringify({jsonrpc:'2.0',id:n,method,params}))})}
function call(method,params={}){if(!ws)return Promise.reject(new Error('尚未连接'));return rpc(ws,method,params)}
function rejectSocketPending(socket,reason){for(const [key,value] of pending){if(value.socket===socket){pending.delete(key);value.reject(reason)}}}
async function connect(){
  if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null}
  if(ws&&ws.readyState<2)ws.close();
  const socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/v1/racp/ws','${RACP_WS_SUBPROTOCOL}');
  ws=socket;$('#status').textContent='连接中';
  return new Promise((resolve,reject)=>{
    let settled=false;
    const fail=error=>{if(settled)return;settled=true;reject(error instanceof Error?error:new Error(String(error)))};
    socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);if(p.socket===socket){pending.delete(m.id);m.error?p.reject(new Error(m.error.message||JSON.stringify(m.error))):p.resolve(m.result)}}if(m.id&&m.method==='approval/request'){const p=m.params||{};const ok=window.confirm((p.title||'需要审批')+'\\n'+(p.summary||''));socket.send(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{approvalId:p.id,decision:ok?'allow-once':'deny',context:{requestId:'mobile-approval-'+Date.now()}}}))}if(m.id&&m.method==='input/request'){const p=m.params||{};const answers=(p.questions||[]).map(q=>{const v=window.prompt(q.question,'');return v===null?null:[v]});socket.send(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{inputId:p.id,answers,context:{requestId:'mobile-input-'+Date.now()}}}))}if(m.method==='session/event'){const x=m.params;if(x?.payload?.item?.content?.text)$('#chat').textContent+=$('#chat').textContent?'\\n'+x.payload.item.content.text:x.payload.item.content.text}};
    socket.onerror=()=>fail(new Error('无法建立桌面连接'));
    socket.onclose=()=>{rejectSocketPending(socket,new Error('连接已断开'));if(ws!==socket)return;$('#status').textContent='已断开';fail(new Error('桌面连接被关闭'));if($('#pair').hidden)reconnectTimer=setTimeout(()=>void connect().catch(()=>{}),1500)};
    socket.onopen=async()=>{try{await rpc(socket,'connection/initialize',{protocolVersion:'1.0',client:{name:'asterdesk-lan-mobile',version:'${APP_VERSION}'},bindings:['RACP-WS'],capabilities:{eventReplay:true,approvals:true,inputRequests:true,turnQueue:true,hostEvents:true,history:true}});socket.send(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}));if(ws!==socket)return;$('#status').textContent='已连接';$('#pair').hidden=true;$('#app').hidden=false;$('#composer').hidden=false;await refresh();if(!settled){settled=true;resolve()}}catch(error){$('#status').textContent='未配对';fail(error);socket.close()}};
  })
}
async function refresh(){const r=await call('session/list');const el=$('#sessions');el.innerHTML='';for(const s of r.sessions||[]){const li=document.createElement('li');li.className='session';li.innerHTML='<i class="dot"></i><div><b></b><small></small></div>';li.querySelector('b').textContent=s.title||'未命名会话';li.querySelector('small').textContent=s.status||'就绪';li.onclick=async()=>{current=s.id;$('#sessionTitle').textContent=s.title||s.id;try{const a=await call('session/attach',{sessionId:s.id,includeSnapshot:true});await call('events/subscribe',{scope:'session',sessionId:s.id});$('#chat').textContent=(a.snapshot?.items||[]).map(x=>x.content?.text||x.content?.message?.content||'').filter(Boolean).join('\\n\\n')||'会话已连接'}catch(e){$('#chat').textContent=String(e)}};el.appendChild(li)}}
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
