import { useEffect, useRef, useState } from "react";

type Chunk = { text: string; nextOffset?: number };
export function MessageDetail({ messageId, read }: { messageId: string; read?: (id: string, offset: number) => Promise<Chunk> }) {
  const [open, setOpen] = useState(false), [offsets, setOffsets] = useState([0]);
  const [page, setPage] = useState<Chunk>(), [error, setError] = useState(""), [loading, setLoading] = useState(false), [attempt, setAttempt] = useState(0);
  const offset = offsets[offsets.length - 1];
  const reader = useRef(read); reader.current = read;
  useEffect(() => {
    const fetch = reader.current;
    if (!open || !fetch) return;
    let current = true;
    setLoading(true); setError(""); setPage(undefined);
    void fetch(messageId, offset).then(result => { if (current) setPage(result); }, reason => { if (current) setError(reason instanceof Error ? reason.message : String(reason)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [open, messageId, offset, attempt]);
  if (!read) return <div role="note">内容较长，当前显示预览。</div>;
  return <div className="message-detail">
    <button type="button" className="history-load" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "收起完整内容" : "内容较长 · 查看完整内容"}</button>
    {open ? <div role="region" aria-label="完整消息内容" aria-busy={loading}>
      {loading ? <div role="status">正在加载…</div> : null}
      {error ? <div role="alert">{error}<button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button></div> : null}
      {page ? <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "60vh", overflow: "auto" }}>{page.text}</pre> : null}
      <div>
        <button type="button" disabled={loading || offsets.length === 1} onClick={() => setOffsets(values => values.slice(0, -1))}>上一段</button>
        <span aria-live="polite"> 第 {offsets.length} 段 </span>
        <button type="button" disabled={loading || page?.nextOffset === undefined || page.nextOffset <= offset} onClick={() => { if (page?.nextOffset !== undefined && page.nextOffset > offset) setOffsets(values => [...values, page.nextOffset!]); }}>下一段</button>
      </div>
    </div> : null}
  </div>;
}
