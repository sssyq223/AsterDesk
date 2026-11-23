import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./attachment-image.css";

type Attachment = {name?: string; kind?: string; mimeType?: string};
export function RemoteAttachment({attachment, messageId, index, load}: {
  attachment: Attachment; messageId: string; index: number;
  load?: (messageId: string, index: number) => Promise<string>;
}) {
  const image = attachment.kind === 'image' || !!attachment.mimeType?.startsWith('image/');
  const ref = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false), [attempt, setAttempt] = useState(0);
  const [src, setSrc] = useState(''), [failed, setFailed] = useState(false), [open, setOpen] = useState(false);
  const name = attachment.name || '图片';
  useEffect(() => {
    if (!image || !ref.current) return;
    const observer = new IntersectionObserver(entries => {if (entries.some(entry => entry.isIntersecting)) {setVisible(true);observer.disconnect();}}, {rootMargin:'120px'});
    observer.observe(ref.current);return () => observer.disconnect();
  }, [image]);
  useEffect(() => {
    if (!image || !visible || !load) return;
    let canceled = false;setFailed(false);
    load(messageId,index).then(value => {if(!canceled)setSrc(value);}, () => {if(!canceled)setFailed(true);});
    return () => {canceled=true;};
  }, [image,visible,load,messageId,index,attempt]);
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {if(event.key==='Escape')setOpen(false);};
    const previous=document.body.style.overflow;document.body.style.overflow='hidden';window.addEventListener('keydown',key);
    return () => {document.body.style.overflow=previous;window.removeEventListener('keydown',key);ref.current?.focus();};
  }, [open]);
  if (!image || !load) return <span className="message-attachment" role="listitem">附件 · {attachment.name || '文件'}</span>;
  return <><button ref={ref} type="button" className="message-attachment-image message-attachment-square remote-image-thumbnail" role="listitem" aria-label={src ? `预览 ${name}` : failed ? `重试加载 ${name}` : `正在加载 ${name}`} aria-busy={!src&&!failed} onClick={() => src ? setOpen(true) : setAttempt(value=>value+1)}>
    {src ? <img src={src} alt={name} onError={()=>{setSrc('');setFailed(true);}} /> : <span>{failed ? '图片加载失败，点击重试' : '正在加载图片…'}<small>{name}</small></span>}
  </button>{open&&src ? createPortal(<div className="remote-image-overlay" role="dialog" aria-modal="true" aria-label={`图片预览 ${name}`} onClick={()=>setOpen(false)}><button autoFocus className="remote-image-close" type="button" aria-label="关闭图片预览" onClick={()=>setOpen(false)}>×</button><img src={src} alt={name} onClick={event=>event.stopPropagation()} /></div>,document.body) : null}</>;
}
