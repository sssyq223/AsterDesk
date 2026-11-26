import { vi } from "vitest";
import { mobileClientHtml } from "../mobile-client";

const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string): string {
  const a = script.indexOf(start), b = script.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error(`Missing connection function: ${start}`);
  return script.slice(a, b);
}

export function connectionHarness(options: { mode?: "lan" | "relay"; view?: string; autoOpen?: boolean; hasConnected?: boolean } = {}) {
  const nodes = new Map<string, any>();
  const query = (key: string) => {
    if (!nodes.has(key)) nodes.set(key, { hidden: false, disabled: false, textContent: "", value: "draft", classList: { toggle() {} } });
    return nodes.get(key);
  };
  const document = { hidden: false }, navigator = { onLine: true };
  let authStatus = 200, fetchError: Error | null = null;
  let handler: ((method: string, params: any) => any) | null = null;
  const calls: { method: string; params: any; socket: any }[] = [], snapshots: any[] = [], notices: string[] = [];
  const sockets: any[] = [];
  const fetcher = vi.fn(async (_url, init) => {
    if (init.signal.aborted) throw new Error("aborted");
    if (fetchError) throw fetchError;
    return { status: authStatus, ok: authStatus === 200, json: async () => ({ authenticated: true }) };
  });
  class Socket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => Promise<void>;
    onclose?: (event: any) => void;
    onerror?: () => void;
    onmessage?: (event: any) => void;
    constructor(..._args: unknown[]) {
      sockets.push(this);
      if (options.autoOpen !== false) void Promise.resolve().then(() => this.open());
    }
    open() {
      this.readyState = 1; void this.onopen?.();
      if (options.mode === "relay") this.onmessage?.({ data: JSON.stringify({ relay: "asterdesk-relay.v1", type: "peer.online" }) });
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
    drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
    async respond(request: any) {
      const call = { method: request.method, params: request.params, socket: this };
      calls.push(call);
      if (!request.id) return;
      const fallback = () => request.method === "events/subscribe" ? { subscriptionId: `sub-${calls.length}` }
        : request.method === "session/attach" ? { session: { id: request.params.sessionId }, snapshot: { items: [], queuedTurns: [] } }
          : { capabilities: {}, ok: true };
      try {
        const result = handler ? await handler(request.method, request.params) : fallback();
        if (result === "NO_RESPONSE") return;
        this.onmessage?.({ data: JSON.stringify({ id: request.id, result: result ?? fallback() }) });
      } catch (error: any) {
        this.onmessage?.({ data: JSON.stringify({ id: request.id, error: { code: error.code, message: error.message } }) });
      }
    }
  }
  const deps = {
    WebSocket: Socket, document, navigator, fetch: fetcher, AbortController,
    location: { protocol: "http:", host: "localhost" }, query, calls, snapshots, notices,
    mode: options.mode || "lan", view: options.view || "chat", connected: options.hasConnected ?? true,
    transmit: (socket: Socket, frame: string) => socket.respond(JSON.parse(frame)),
  };
  const api = new Function(...Object.keys(deps), `
    const TRANSPORT_MODE=mode,RACP_SUBPROTOCOL='racp.v1',CLIENT_VERSION='test',$=query;
    let rpcId=1,ws=null,reconnectTimer=null,connectionReady=false,hasConnected=connected,pairingBusy=false;
    let currentView=view,currentSession='s',currentSessionMeta={id:'s'},sessionSelection=0,hostSubscription=null,currentSubscription=null;
    let serverCapabilities={},relayPair={pairId:'pair'},relayKey={},pendingAttachments=[{id:'file'}],pendingInteractions=[{id:'approval'}];
    const pending=new Map(),eventDelivery={timer:null,subscriptions:new Map(),cursors:new Map(),count:0};
    const loadRelayPair=()=>relayPair,relayAesKey=async()=>({}),b64ToBytes=()=>[],decryptRelayFrame=async frame=>frame;
    const setStatus=(label)=>{query('#status').textContent=label},renderDisconnectedHome=()=>{};
    const saveCurrentDraft=()=>{},renderQueue=()=>{},renderInteractions=()=>{},renderComposerControls=()=>{};
    const applySelectedSnapshot=(value,preserve)=>{snapshots.push({id:currentSession,value,preserve});return {snapshot:value.snapshot||{}}};
    const trackEventSubscription=(socket,id,scope,sessionId)=>eventDelivery.subscriptions.set(id,{socket,scope,sessionId});
    const receiveEventNotification=()=>{},enqueueInteraction=()=>{},showToast=value=>notices.push(value);
    const sendSocket=async(socket,frame)=>{void transmit(socket,frame)};
    const refresh=async()=>{await rpc(ws,'session/list')};
    const reconcileSelectedSession=async()=>{await restoreConnectionSession(ws,connectionControl.generation,currentSession,sessionSelection)};
    ${section("function rpc(", "async function selectSession(")}
    ${section("function pauseMobileConnection(", "document.addEventListener('visibilitychange',()=>{if(document.hidden)pauseMobileConnection()")}
    return {connect,resume:resumeMobileConnection,pause:pauseMobileConnection,rpc,
      state:()=>({currentView,currentSession,currentSubscription,hostSubscription,connectionReady,hasConnected,ws,reconnectTimer,
        pending:pending.size,subscriptions:eventDelivery.subscriptions.size,pendingAttachments,pendingInteractions,...connectionControl}),
      choose:(id,nextView=currentView)=>{currentSession=id;currentView=nextView;sessionSelection++},
      view:()=>currentView,dispose:()=>{clearConnectionRetry();connectionControl.generation++;connectionControl.cancel?.();if(ws){const old=ws;ws=null;old.close()}}
    };
  `)(...Object.values(deps));
  return {
    ...api, sockets, calls, snapshots, notices, nodes, document, navigator, fetcher,
    auth(status: number) { authStatus = status; },
    fetchFails(error: Error | null) { fetchError = error; },
    handle(fn: typeof handler) { handler = fn; },
  };
}
