/** Browser-only RACP adapter. Keep ordering and cancellation owned by one stream. */
export const mobileHttpTransportScript = String.raw`
function createLanHttpSocket(){
  const CONNECTING=WebSocket.CONNECTING??0,OPEN=WebSocket.OPEN??1,CLOSED=WebSocket.CLOSED??3;
  let readyState=CONNECTING,streamId=null,closed=false,sendChain=Promise.resolve(),sending=null;
  const es=new EventSource('/v1/racp/stream');
  const dispose=()=>{
    closed=true;readyState=CLOSED;streamId=null;
    sending?.abort();sending=null;
    es.close();
  };
  const closeLocal=(code,reason)=>{
    if(closed)return;
    dispose();socket.onclose?.({code,reason});
  };
  const socket={
    get readyState(){return readyState},
    onopen:null,onmessage:null,onerror:null,onclose:null,
    send(payload){
      if(readyState!==OPEN||!streamId)throw new Error('连接尚未就绪');
      const currentId=streamId;
      const work=sendChain.then(async()=>{
        if(closed||readyState!==OPEN||streamId!==currentId)throw new Error('连接已断开');
        const controller=new AbortController();sending=controller;
        const timer=setTimeout(()=>controller.abort(),10000);
        try{
          const response=await fetch('/v1/racp/stream/'+encodeURIComponent(currentId)+'/send',{
            method:'POST',credentials:'same-origin',cache:'no-store',
            headers:{'content-type':'application/json; charset=utf-8'},body:payload,signal:controller.signal,
          });
          if(response.status===401){closeLocal(1008,'unauthorized');throw new Error('需要重新配对')}
          if(!response.ok)throw new Error('桌面暂时无法接收消息');
          if(closed||streamId!==currentId)throw new Error('连接已断开');
        }finally{clearTimeout(timer);if(sending===controller)sending=null}
      });
      // Observe errors even for WebSocket-compatible callers that ignore receipts.
      // Never replay queued frames on a replacement stream after an uncertain send.
      sendChain=work.catch(error=>{closeLocal(1006,'send failed');throw error});
      void sendChain.catch(()=>{});
      return sendChain;
    },
    close(){
      if(closed)return;
      const currentId=streamId;dispose();
      if(currentId){
        void fetch('/v1/racp/stream/'+encodeURIComponent(currentId)+'/close',{
          method:'POST',credentials:'same-origin',cache:'no-store',keepalive:true,
        }).catch(()=>{});
      }
    },
  };
  es.addEventListener('ready',event=>{
    if(closed)return;
    try{
      const payload=JSON.parse(event.data||'{}');
      if(typeof payload.streamId!=='string'||!/^[A-Za-z0-9_-]+$/.test(payload.streamId)){
        closeLocal(1006,'invalid stream ready');return;
      }
      streamId=payload.streamId;readyState=OPEN;void socket.onopen?.();
    }catch{closeLocal(1006,'invalid stream ready')}
  });
  es.onmessage=event=>{if(!closed&&readyState===OPEN)socket.onmessage?.({data:event.data})};
  es.addEventListener('close',event=>{
    let code=1000;
    try{const value=JSON.parse(event.data||'{}');if(typeof value.code==='number')code=value.code}catch{}
    closeLocal(code,'');
  });
  es.onerror=()=>{
    if(closed)return;
    const wasOpen=readyState===OPEN;dispose();
    if(wasOpen)socket.onclose?.({code:1006,reason:''});else socket.onerror?.();
  };
  return socket;
}
`;
