import { vi } from "vitest";
import { mobileClientHtml } from "../mobile-client";

const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string): string {
  const a = script.indexOf(start), b = script.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error(`Missing connection function: ${start}`);
  return script.slice(a, b);
}

export function connectionHarness(options: { mode?: "lan" | "relay"; view?: string; autoOpen?: boolean; hasConnected?: boolean; httpStream?: boolean; httpStreamError?: boolean; storage?: Map<string, string> } = {}) {
  const nodes = new Map<string, any>();
  const query = (key: string) => {
    if (!nodes.has(key)) nodes.set(key, { hidden: false, disabled: false, textContent: "", value: "draft", classList: { toggle() {} } });
    return nodes.get(key);
  };
  const document = { hidden: false }, navigator = { onLine: true };
  let authStatus = 200, fetchError: Error | null = null, httpStreamError = options.httpStreamError ?? false;
  let handler: ((method: string, params: any) => any) | null = null;
  const calls: { method: string; params: any; socket: any }[] = [], snapshots: any[] = [], notices: string[] = [];
  const sockets: any[] = [];
  const eventSources: any[] = [];
  let streamSequence = 0;
  const activeStreams = new Map<string, any>();
  const storageMap = options.storage ?? new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, String(value)); },
    removeItem: (key: string) => { storageMap.delete(key); },
  };
  class MockEventSource {
    url: string;
    closed = false;
    streamId: string;
    onmessage: ((event: any) => void) | null = null;
    onerror: (() => void) | null = null;
    listeners = new Map<string, Set<(event: any) => void>>();
    constructor(url: string) {
      this.url = url;
      this.streamId = `stream-${++streamSequence}`;
      eventSources.push(this);
      activeStreams.set(this.streamId, this);
      void Promise.resolve().then(() => {
        if (this.closed) return;
        if (httpStreamError || authStatus !== 200 || fetchError) {
          this.onerror?.();
          return;
        }
        this.emit("ready", JSON.stringify({ streamId: this.streamId }));
      });
    }
    addEventListener(type: string, fn: (event: any) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    emit(type: string, data: string) {
      if (this.closed) return;
      if (type === "message") {
        this.onmessage?.({ data });
        return;
      }
      for (const fn of this.listeners.get(type) ?? []) fn({ data });
    }
    close() {
      this.closed = true;
      activeStreams.delete(this.streamId);
    }
  }
  const dispatchRpc = async (request: any, target: any, emit: (frame: string) => void) => {
    const call = { method: request.method, params: request.params, socket: target };
    calls.push(call);
    if (!request.id) return;
    const fallback = () => request.method === "events/subscribe" ? { subscriptionId: `sub-${calls.length}` }
      : request.method === "session/attach" ? { session: { id: request.params.sessionId }, snapshot: { items: [], queuedTurns: [] } }
        : { capabilities: {}, ok: true };
    try {
      const result = handler ? await handler(request.method, request.params) : fallback();
      if (result === "NO_RESPONSE") return;
      emit(JSON.stringify({ id: request.id, result: result ?? fallback() }));
    } catch (error: any) {
      emit(JSON.stringify({ id: request.id, error: { code: error.code, message: error.message } }));
    }
  };
  const fetcher = vi.fn(async (url, init = {}) => {
    if (init.signal?.aborted) throw new Error("aborted");
    if (fetchError) throw fetchError;
    const streamMatch = /^\/v1\/racp\/stream\/([^/]+)\/(send|close)$/.exec(String(url));
    if (streamMatch) {
      if (authStatus === 401) return { status: 401, ok: false, json: async () => ({ code: "DEVICE_AUTH_REQUIRED" }) };
      const stream = activeStreams.get(decodeURIComponent(streamMatch[1]!));
      if (!stream) return { status: 404, ok: false, json: async () => ({ code: "STREAM_NOT_FOUND" }) };
      if (streamMatch[2] === "close") {
        stream.close();
        return { status: 204, ok: true };
      }
      void dispatchRpc(JSON.parse(String(init.body)), stream, (frame) => stream.emit("message", frame));
      return { status: 204, ok: true };
    }
    return { status: authStatus, ok: authStatus === 200, json: async () => ({ authenticated: true }) };
  });
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    onopen?: () => Promise<void>;
    onclose?: (event: any) => void;
    onerror?: () => void;
    onmessage?: (event: any) => void;
    constructor(..._args: unknown[]) {
      sockets.push(this);
      if (options.autoOpen !== false) {
        void Promise.resolve().then(() => {
          if (options.mode !== "relay" && (authStatus !== 200 || fetchError)) this.drop(1006);
          else this.open();
        });
      }
    }
    open() {
      this.readyState = 1; void this.onopen?.();
      if (options.mode === "relay") this.onmessage?.({ data: JSON.stringify({ relay: "asterdesk-relay.v1", type: "peer.online" }) });
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
    drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
    async respond(request: any) {
      await dispatchRpc(request, this, (frame) => this.onmessage?.({ data: frame }));
    }
  }
  const deps = {
    WebSocket: Socket, EventSource: options.httpStream ? MockEventSource : undefined, localStorage, document, navigator, fetch: fetcher, AbortController,
    location: { protocol: "http:", host: "localhost" }, query, calls, snapshots, notices,
    mode: options.mode || "lan", view: options.view || "chat", connected: options.hasConnected ?? true,
    transmit: (socket: any, frame: string) => {
      if (typeof socket.respond === "function") return socket.respond(JSON.parse(frame));
      return socket.send(frame);
    },
  };
  const api = new Function(...Object.keys(deps), `
    const clearPrediction=()=>{},requestPrediction=()=>{};
    const TRANSPORT_MODE=mode,RACP_SUBPROTOCOL='racp.v1',CLIENT_VERSION='test',$=query;
    let rpcId=1,ws=null,reconnectTimer=null,connectionReady=false,hasConnected=connected,pairingBusy=false;
    let currentView=view,currentSession='s',currentSessionMeta={id:'s'},sessionSelection=0,hostSubscription=null,currentSubscription=null;
    let serverCapabilities={},relayPair={pairId:'pair'},relayKey={},pendingAttachments=[{id:'file'}],pendingInteractions=[{id:'approval'}];
    const recentHistory=new WeakMap();let historyPreviewSocket=null;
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
    return {connect,resume:resumeMobileConnection,keepalive:keepaliveMobileConnection,pause:pauseMobileConnection,rpc,
      state:()=>({currentView,currentSession,currentSubscription,hostSubscription,connectionReady,hasConnected,ws,reconnectTimer,lanTransportMode,
        pending:pending.size,subscriptions:eventDelivery.subscriptions.size,pendingAttachments,pendingInteractions,...connectionControl}),
      choose:(id,nextView=currentView)=>{currentSession=id;currentView=nextView;sessionSelection++},
      view:()=>currentView,dispose:()=>{clearConnectionRetry();connectionControl.generation++;connectionControl.cancel?.();if(ws){const old=ws;ws=null;old.close()}}
    };
  `)(...Object.values(deps));
  return {
    ...api, sockets, eventSources, storage: storageMap, calls, snapshots, notices, nodes, document, navigator, fetcher,
    auth(status: number) { authStatus = status; },
    fetchFails(error: Error | null) { fetchError = error; },
    streamFails(value: boolean) { httpStreamError = value; },
    handle(fn: typeof handler) { handler = fn; },
  };
}
