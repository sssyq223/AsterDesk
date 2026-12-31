export const sessionContextTrigger = String.raw`<button id="openSessionContext" type="button" class="icon-button" aria-label="查看会话概览" aria-haspopup="dialog" aria-controls="sessionContext" aria-expanded="false" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M14 4v16"/><path d="M14 4h4a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-4z" fill="currentColor" opacity=".16"/></svg></button>`;

export const sessionContextDialog = String.raw`
<dialog id="sessionContext" aria-labelledby="sessionContextTitle">
  <div class="context-shell">
    <header>
      <h2 id="sessionContextTitle">会话概览</h2>
      <button type="button" id="refreshSessionContext" aria-label="刷新会话概览">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-.8 6M20 4v6h-6"/></svg>
      </button>
      <button type="button" id="closeSessionContext" aria-label="关闭会话概览" autofocus>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </header>
    <div class="context-scroll">
      <p id="sessionContextNotice" role="status"></p>
      <button type="button" id="retrySessionContext" class="secondary" hidden>重试</button>
      <div id="sessionContextBody"></div>
    </div>
  </div>
</dialog>`;

export const sessionContextStyles = String.raw`
#openSessionContext{display:grid;place-items:center;width:36px;height:36px;padding:0;background:none;border:0;color:var(--text);border-radius:50%}
#openSessionContext svg{width:21px;height:21px}
#sessionContext{position:fixed;inset:0;margin:0 0 0 auto;width:min(89vw,380px);max-width:none;height:100%;height:100dvh;
  max-height:none;padding:0;border:0;border-left:1px solid var(--line);background:var(--sky,var(--page));color:var(--text);
  box-shadow:-10px 0 36px #0002;overflow:hidden}
#sessionContext::backdrop{background:rgb(12 16 22 / 38%)}
@media(prefers-reduced-motion:no-preference){
  #sessionContext[open]{animation:context-slide .2s cubic-bezier(.2,.8,.3,1)}
  @keyframes context-slide{from{transform:translateX(100%)}}
}
#sessionContext .context-shell{height:100%;display:flex;flex-direction:column;padding-top:env(safe-area-inset-top);padding-right:env(safe-area-inset-right)}
#sessionContext header{display:flex;align-items:center;flex:none;gap:4px;border-bottom:1px solid var(--line);padding:6px 12px 6px 18px}
#sessionContext h2{flex:1;font-size:16px}
#sessionContext header button{display:grid;place-items:center;width:40px;height:40px;padding:0;color:inherit;background:none;border:0;border-radius:50%}
#sessionContext header button:active,#openSessionContext:active{background:var(--surface-raised)}
#sessionContext svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#sessionContext .context-scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:16px 16px calc(24px + env(safe-area-inset-bottom))}
#sessionContextNotice:not(:empty){margin:32px auto 12px;color:var(--muted);text-align:center}
#retrySessionContext{display:block;margin:auto}
#sessionContextBody{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;line-height:1.5;font-size:13px;font-variant-numeric:tabular-nums}
#sessionContextBody h3{display:flex;justify-content:space-between;align-items:center;font-size:14px;margin:0 3px 8px}
#sessionContextBody small{color:var(--muted);font-size:12px;font-weight:500}
#sessionContextBody progress{display:block;width:100%;height:5px;margin:0 0 10px;accent-color:var(--status-connected)}
#sessionContextBody ul,#sessionContextBody .context-branch{list-style:none;padding:0;margin:0;background:var(--pane,var(--surface));border:1px solid var(--edge,var(--line));border-radius:12px}
#sessionContextBody li,#sessionContextBody .context-branch{display:flex;align-items:baseline;gap:8px;padding:11px 12px}
#sessionContextBody li+li{border-top:1px solid var(--line)}
#sessionContextBody .context-branch{align-items:center;background:var(--pane,var(--surface-raised))}
#sessionContextBody .context-branch small{flex:none}
#sessionContextBody bdi{flex:1;min-width:0;overflow-wrap:anywhere;white-space:pre-wrap}
#sessionContextBody .context-path{font:12px/1.6 var(--font-mono,monospace)}
#sessionContextBody .context-note{display:block;text-align:center;padding:10px 0 2px}
#sessionContextBody .context-badge{flex:none;padding:1px 5px;border-radius:5px;font-size:11px;font-weight:600;color:var(--muted);background:color-mix(in srgb,currentColor 9%,transparent)}
#sessionContextBody .context-positive{color:var(--success,var(--status-connected))}
#sessionContextBody .context-negative{color:var(--danger)}
#sessionContextBody .context-active{color:var(--warning,var(--status-connecting))}
`;

export const sessionContextScript = String.raw`
const syncSessionContext=(()=>{
  const trigger=$('#openSessionContext'),dialog=$('#sessionContext'),body=$('#sessionContextBody');
  const refresh=$('#refreshSessionContext'),notice=$('#sessionContextNotice'),retry=$('#retrySessionContext');
  const fileStates=new Map([['added','新增'],['modified','修改'],['deleted','删除'],['renamed','重命名'],['untracked','未跟踪']]);
  const taskStates=new Map([['pending','待办'],['in_progress','进行中'],['blocked','受阻'],['completed','已完成'],['cancelled','已取消']]);
  let generation=0;

  function element(tag,value,className){
    const node=document.createElement(tag);
    if(value!==undefined)node.textContent=value;
    if(className)node.className=className;
    return node;
  }
  function fileRow(item){
    const row=element('li');
    row.append(element('span',fileStates.get(item.status)||item.status,'context-badge'),element('bdi',item.path,'context-path'));
    for(const [count,sign,tone] of [[item.additions,'+','positive'],[item.deletions,'−','negative']]){
      if(Number.isSafeInteger(count)&&count>=0)row.append(element('small',sign+count,'context-'+tone));
    }
    return row;
  }
  function taskRow(item){
    const row=element('li');
    const tone=item.status==='completed'?' context-positive':item.status==='in_progress'?' context-active':item.status==='blocked'?' context-negative':'';
    row.append(element('span',taskStates.get(item.status)||'待办','context-badge'+tone),element('bdi',item.text));
    return row;
  }
  function group(title,data,empty,renderRow){
    const section=element('section'),heading=element('h3',title);
    section.append(heading);
    if(data===null){section.append(element('small','暂不可用','context-note'));return section}
    const {items,total,done}=data;
    heading.append(element('small',done===undefined?String(total):done+' / '+total+' 已完成'));
    if(!items.length&&!total)section.append(element('small',data.partial?'近期记录中没有文件变更':empty,'context-note'));
    if(total&&done!==undefined){
      const bar=element('progress');bar.max=total;bar.value=done;bar.setAttribute('aria-label','待办完成进度');section.append(bar);
    }
    if(items.length){
      const list=element('ul');
      for(const item of items)list.append(renderRow(item));
      section.append(list);
    }
    if(items.length<total)section.append(element('small','仅显示 '+items.length+' / '+total+' 项','context-note'));
    if(data.partial)section.append(element('small','仅显示近期记录','context-note'));
    return section;
  }
  function reset(message=''){
    body.replaceChildren();notice.textContent=message;retry.hidden=true;refresh.disabled=false;
  }
  function close(){
    generation++;
    if(dialog.open)dialog.close();
    trigger.setAttribute('aria-expanded','false');reset();
  }
  function sync(){
    close();trigger.hidden=currentView!=='chat'||!currentSession;
  }
  async function load(){
    const sessionId=currentSession,selection=sessionSelection,socket=ws,request=++generation;
    if(!dialog.open||currentView!=='chat'||!sessionId)return;
    if(!connectionReady||!socket){reset('桌面未连接，请在连接恢复后重试');retry.hidden=false;return}
    const current=()=>dialog.open&&request===generation&&sessionId===currentSession&&selection===sessionSelection&&
      socket===ws&&connectionReady&&currentView==='chat';
    reset('正在加载会话概览…');refresh.disabled=true;
    try{
      const result=await call('session/context',{sessionId});
      if(!current())return;
      if(result?.sessionId!==sessionId)throw new Error('Session context mismatch');
      const branch=element('div',undefined,'context-branch');
      branch.append(element('small','Git 分支'),element('bdi',result.detached?'分离 HEAD':result.branch||'暂不可用','context-path'));
      body.replaceChildren(branch,group('文件变更',result.files,'暂无文件变更',fileRow),group('待办事项',result.todos,'暂无待办事项',taskRow));
      notice.textContent='';refresh.disabled=false;
    }catch{
      if(current()){reset('会话概览暂不可用');retry.hidden=false}
    }
  }
  trigger.onclick=()=>{
    if(!currentSession||currentView!=='chat'||dialog.open)return;
    dialog.showModal();trigger.setAttribute('aria-expanded','true');return load();
  };
  refresh.onclick=retry.onclick=load;
  $('#closeSessionContext').onclick=close;
  dialog.onclick=event=>{if(event.target===dialog)close()};
  dialog.oncancel=event=>{event.preventDefault();close()};
  return sync;
})();
`;
