/** Inline with the queue controller. Only re-encoded pixels and opaque IDs cross a reload. */
export const mobileQueuePreviewsScript = String.raw`
const mobileAttachmentPreviewUrls=new Map();
const queuePreviews=(()=>{
 const storageKey='asterdesk.mobile.queue-previews.v1',ttl=60*60*1000,maxImages=24,maxChars=224*1024;
 const opaque=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(value);
 const jpeg=value=>typeof value==='string'&&value.length<=8192&&/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(value);
 const fresh=at=>Number.isSafeInteger(at)&&at<=Date.now()&&Date.now()-at<ttl;
 let identity=null,rows=[];
 function erase(){try{sessionStorage.removeItem(storageKey)}catch{/* Storage is optional in private tabs. */}}
 function save(){
  if(!identity)return;
  rows=rows.filter(row=>fresh(row.at)).slice(-maxImages);
  // Never serialize a File, blob URL, attachment ID, prompt, or untrusted extra fields.
  const images=rows.filter(row=>row.src&&row.persist).map(({session,key,id,index,at,src})=>({session,key,id,index,at,src}));
  if(!images.length){erase();return}
  try{
   const data=JSON.stringify({identity,images});
   if(data.length<=maxChars)sessionStorage.setItem(storageKey,data);else erase();
  }catch{erase()}
 }
 function identify(initialized){
  const host=initialized?.server?.hostId,device=initialized?.principal?.subject;
  const next=opaque(host)&&opaque(device)&&device.startsWith('dev_')?host+':'+device:null;
  if(identity&&identity===next){if(rows.some(row=>!fresh(row.at)))save();return}
  const changed=!!identity;
  identity=next;rows=[];
  for(const preview of mobileAttachmentPreviewUrls.values())URL.revokeObjectURL(preview.url);
  mobileAttachmentPreviewUrls.clear();
  if(changed)renderQueue();
  if(!identity){erase();return}
  try{
   const raw=sessionStorage.getItem(storageKey);if(!raw)return;
   const saved=raw.length<=maxChars&&JSON.parse(raw);
   if(saved?.identity!==identity||!Array.isArray(saved.images)||saved.images.length>maxImages){erase();return}
   for(const image of saved.images){
    const {session,key,id,index,at,src}=image||{};
    if(opaque(session)&&opaque(key)&&key.startsWith('mobile-')&&(id===null||opaque(id))&&
       Number.isInteger(index)&&index>=0&&index<256&&fresh(at)&&jpeg(src))rows.push({session,key,id,index,at,src,persist:true});
   }
   if(rows.length!==saved.images.length)save();
  }catch{erase()}
 }
 async function compress(preview){
  try{
   const image=new Image();image.decoding='async';image.src=preview.url;await image.decode();
   if(mobileAttachmentPreviewUrls.get(preview.id)!==preview)return;
   const width=image.naturalWidth,height=image.naturalHeight;
   if(!width||!height)return;
   const canvas=document.createElement('canvas'),scale=Math.min(1,96/Math.max(width,height));
   canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
   canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
   const src=canvas.toDataURL('image/jpeg',0.65);if(!jpeg(src))return;
   preview.src=src;
   // Decoding can finish after cancellation, a session switch, or a new pairing.
   let dirty=false;
   for(const row of rows)if(row.local===preview){row.src=src;dirty=true}
   if(dirty)save();
  }catch{/* Unsupported decoders and canvas limits leave the live blob untouched. */}
 }
 function remember(attachment,file){
  const type=file?.type||attachment?.mimeType||'';
  if(!attachment?.id||!type.startsWith('image/'))return;
  let url;try{url=URL.createObjectURL(file)}catch{return}
  const id=attachment.id,preview={id,session:currentSession,url};
  const previous=mobileAttachmentPreviewUrls.get(id);if(previous)URL.revokeObjectURL(previous.url);
  mobileAttachmentPreviewUrls.set(id,preview);
  while(mobileAttachmentPreviewUrls.size>maxImages){
   const [old]=mobileAttachmentPreviewUrls.values();URL.revokeObjectURL(old.url);mobileAttachmentPreviewUrls.delete(old.id);
  }
  if(identity&&/^image\/(png|jpeg|gif|webp|avif)$/i.test(type))void compress(preview);
 }
 function submit({sessionId:session,key,attachments},wasActive){
  if(!identity||!opaque(session)||!opaque(key)||!attachments.length)return;
  const at=Date.now(),before=rows.length;
  attachments.forEach((attachment,index)=>{
   const local=mobileAttachmentPreviewUrls.get(attachment.id);
   if(local?.session===session&&index<256)rows.push({session,key,id:null,index,at,local,src:local.src,persist:wasActive});
  });
  if(rows.length!==before)save();
 }
 function remove(session,id,key){
  const before=rows.length;
  rows=rows.filter(row=>row.session!==session||!(id&&row.id===id||key&&row.key===key));
  if(rows.length!==before)save();
 }
 function accept(session,turn,key=turn?.idempotencyKey){
  if(turn?.status!=='queued'){remove(session,turn?.id,key);return}
  if(!opaque(turn.id)||!key)return;
  let dirty=false;
  for(const row of rows)if(row.session===session&&row.key===key&&!row.id){row.id=turn.id;row.persist=true;dirty=true}
  if(dirty)save();
 }
 function reconcile(session,turns,snapshot){
  for(const turn of turns)accept(session,turn);
  const before=rows.length;
  rows=rows.filter(row=>{
   if(row.session!==session)return true;
   // Membership events can overtake admission. Only a fresh snapshot can retire a lost reply.
   if(!row.id)return !snapshot||submittedPrompts.has(row.key)&&!submittedPrompts.get(row.key).failed;
   return turns.some(turn=>turn.id===row.id&&(!turn.idempotencyKey||turn.idempotencyKey===row.key));
  });
  if(rows.length!==before)save();
 }
 function images(session,turn,attachments){
  if(rows.some(row=>!fresh(row.at)))save();
  const matches=rows.filter(row=>row.session===session&&row.id&&row.id===turn.id);
  if(matches.length){
   return matches.filter(row=>!turn.idempotencyKey||row.key===turn.idempotencyKey).map(({index,local,src})=>({
    src:local&&mobileAttachmentPreviewUrls.get(local.id)===local?local.url:src,
    name:turn.queuedInput?.attachmentNames?.[index]??attachments?.[index]?.name,
   })).filter(image=>image.src);
  }
  return (attachments||[]).map(attachment=>{
   const preview=mobileAttachmentPreviewUrls.get(attachment.id);
   return preview?.session===session&&(attachment.kind==='image'||attachment.mimeType?.startsWith('image/'))?{src:preview.url,name:attachment.name}:null;
  }).filter(Boolean);
 }
 return {identify,remember,submit,accept,reconcile,remove,images};
})();
const rememberAttachmentPreview=queuePreviews.remember;
`;
