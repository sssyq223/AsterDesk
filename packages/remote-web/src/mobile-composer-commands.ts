// Only explicit local actions are consumed; other prompts still reach the host.
export const mobileComposerCommandsScript = String.raw`
const mobileCommands=[
 {name:'compact',label:'压缩上下文'},
 {name:'new',label:'新建会话'},
 {name:'plan',label:'切换到计划模式'},
 {name:'goal',label:'切换到目标模式'},
 {name:'agent',label:'切换到代理模式'}
];
let slashMenuIndex=0;
function updateSlashMenuSelection(){
 const buttons=[...$('#slashMenu').querySelectorAll('button')];
 if(!buttons.length){slashMenuIndex=0;return}
 slashMenuIndex=((slashMenuIndex%buttons.length)+buttons.length)%buttons.length;
 buttons.forEach((button,index)=>{
  const active=index===slashMenuIndex;
  button.classList.toggle('is-active',active);
  button.setAttribute('aria-selected',String(active));
  if(active)button.scrollIntoView?.({block:'nearest'});
 });
}
function hideSlashMenu(){
 const menu=$('#slashMenu');menu.hidden=true;menu.replaceChildren();slashMenuIndex=0;
}
function renderSlashMenu(){
 const menu=$('#slashMenu'),value=$('#prompt').value;
 hideSlashMenu();
 if(!/^\/[a-z]*$/i.test(value))return;
 const matches=mobileCommands.filter(command=>command.name.startsWith(value.slice(1).toLowerCase()));
 if(!matches.length)return;
 $('#contextPanel').hidden=true;closeControlMenus();
 matches.forEach((command,index)=>{
  const option=document.createElement('button');option.type='button';option.dataset.command=command.name;option.setAttribute('role','option');
  const name=document.createElement('strong');name.textContent='/'+command.name;
  const label=document.createElement('span');label.textContent=command.label;
  option.append(name,label);
  option.onpointerenter=()=>{slashMenuIndex=index;updateSlashMenuSelection()};
  option.onclick=()=>runComposerCommand(command);
  menu.appendChild(option);
 });
 menu.hidden=false;menu.scrollTop=0;slashMenuIndex=0;updateSlashMenuSelection();
}
function compactionBlocker(){
 if(!currentSession||!currentSessionMeta)return '请先打开已有会话';
 if(!ws||ws.readyState!==WebSocket.OPEN||!connectionReady)return '请先连接桌面端';
 if(turnState.active)return turnState.activity==='compaction'?'正在压缩上下文，请稍候':'任务运行中，结束后可压缩上下文';
 return '';
}
function runComposerCommand(command,fromPanel=false){
 if(!fromPanel&&pendingAttachments.length)return showToast('请先移除附件再使用命令');
 if(creatingConversation)return showToast('正在创建会话，请稍后重试');
 if(command.name==='compact'){
  const reason=compactionBlocker();if(reason)return showToast(reason);
 }else if(command.name!=='new'&&(!ws||ws.readyState!==WebSocket.OPEN||!connectionReady))return showToast('请先连接桌面端');
 hideSlashMenu();$('#contextPanel').hidden=true;
 if(!fromPanel){applyDraft('');saveCurrentDraft();syncComposerInset()}
 if(command.name==='compact'){void requestCompaction();return}
 if(command.name==='new'){void clearSelectedSession();return}
 if(currentSessionMeta?.personalAssistant===true&&(command.name==='plan'||command.name==='goal')){showToast('个人助手保持在默认对话模式');return}
 void configureSession({mode:command.name},'会话模式');
 if(!currentSessionMeta)showToast('新会话将使用 '+command.name+' 模式');
}
function handleSlashSubmission(value){
 if(value==='/'){renderSlashMenu();return true}
 const command=mobileCommands.find(item=>'/'+item.name===value.toLowerCase());
 if(!command)return false;
 runComposerCommand(command);return true;
}
$('#prompt').addEventListener('input',event=>{if(!event.isComposing)renderSlashMenu()});
$('#prompt').addEventListener('compositionend',renderSlashMenu);
$('#prompt').addEventListener('focus',renderSlashMenu);
$('#prompt').addEventListener('keydown',event=>{
 const menu=$('#slashMenu');
 if(menu.hidden||event.isComposing)return;
 if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();hideSlashMenu();return}
 const buttons=[...menu.querySelectorAll('button')];
 if(!buttons.length)return;
 if(event.key==='ArrowDown'){event.preventDefault();event.stopImmediatePropagation();slashMenuIndex+=1;updateSlashMenuSelection();return}
 if(event.key==='ArrowUp'){event.preventDefault();event.stopImmediatePropagation();slashMenuIndex-=1;updateSlashMenuSelection();return}
 if((event.key==='Tab'||event.key==='Enter')&&!event.shiftKey&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
  event.preventDefault();event.stopImmediatePropagation();
  const chosen=buttons[slashMenuIndex]||buttons[0];
  chosen?.click();
 }
});
document.addEventListener('click',event=>{if(!$('#slashMenu').hidden&&!event.target.closest('#slashMenu,#prompt,#send'))hideSlashMenu()});
$('#context').onclick=()=>{
 const panel=$('#contextPanel');panel.hidden=!panel.hidden;
 if(!panel.hidden){hideSlashMenu();closeControlMenus();renderComposerControls()}
};
$('#compact').onclick=()=>runComposerCommand({name:'compact'},true);
`;
