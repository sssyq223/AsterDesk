import { useState } from "react";
import type { AssistantSnapshot } from "@asterdesk/shared";
import { Button } from "./ui";
import "./assistant-proposal.css";

export function ProposalCard({proposal:p,projectPath,busy,onConfirm,onDiscard}:{proposal:NonNullable<AssistantSnapshot["proposals"]>[number];projectPath?:string;busy:boolean;onConfirm:()=>void;onDiscard:()=>void}) {
 const [consent,setConsent]=useState(false);
 return <article className="assistant-task assistant-proposal"><header><strong>{p.title}</strong><span>等待你确认 · 未派工</span></header><p>项目：{projectPath??"项目未知，请勿确认"}</p><h4>目标</h4><p style={{whiteSpace:"pre-wrap"}}>{p.objective}</p><h4>验收标准</h4><p style={{whiteSpace:"pre-wrap"}}>{p.acceptance}</p><p>汇报时间：{p.reportAt?new Date(p.reportAt).toLocaleString():"未指定"}</p><label className="assistant-consent"><input type="checkbox" disabled={busy} checked={consent} onChange={e=>setConsent(e.target.checked)}/>授权在所选项目内后台派工与独立评审，最长 24 小时、最多 8 次派工。沿用助理会话的权限上限及模型，未配置时使用应用默认模型；复用会话保留原模型，不自动切换。</label><footer><Button disabled={busy||!consent||!projectPath} onClick={onConfirm}>确认并派工</Button><Button disabled={busy} onClick={onDiscard}>丢弃提案</Button></footer></article>;
}

