import { useTranslation } from "react-i18next";
import { useState } from "react";
import type { AssistantSnapshot } from "@asterdesk/shared";
import { Button } from "./ui";
import "./assistant-proposal.css";

export function ProposalCard({ proposal: p, projectPath, busy, onConfirm, onDiscard }: {
  proposal: NonNullable<AssistantSnapshot["proposals"]>[number];
  projectPath?: string;
  busy: boolean;
  onConfirm: (sessionId: string | null, independentReview: boolean) => void;
  onDiscard: () => void;
}) {
  const [consent, setConsent] = useState(false);
  const [independentReview, setIndependentReview] = useState(false);
  const [sessionId, setSessionId] = useState(p.sessionId ?? "");
  const candidates = p.candidates ?? [];
  const selected = candidates.find(candidate => candidate.sessionId === sessionId);
  const eligible = !sessionId || !!selected?.reusable;
  return <article className="assistant-task assistant-proposal">
    <header><strong>{p.title}</strong><span>等待你确认 · 未派工</span></header>
    <p>执行目录：{projectPath ?? "目录未知，请勿确认"}</p>
    <h4>目标</h4><p style={{ whiteSpace: "pre-wrap" }}>{p.objective}</p>
    <h4>验收标准</h4><p style={{ whiteSpace: "pre-wrap" }}>{p.acceptance}</p>
    <p>汇报时间：{p.reportAt ? new Date(p.reportAt).toLocaleString() : "未指定"}</p>
    <label className="assistant-session-choice">工作会话
      <select aria-label="工作会话" disabled={busy} value={sessionId} onChange={event => {
        setSessionId(event.target.value); setConsent(false);
      }}>
        <option value="">新建独立工作会话</option>
        {sessionId && !selected && <option value={sessionId} disabled>原选会话已不可用，请改选</option>}
        {candidates.map(candidate => <option key={candidate.sessionId} value={candidate.sessionId} disabled={!candidate.reusable}>
          {candidate.summary}{candidate.reusable ? "" : "（暂不可复用）"}
        </option>)}
      </select>
    </label>
    <p>工具权限在助理菜单「角色与设置 → 工具执行权限」中设置。默认每次询问时，Bash 仍需到工作会话批准；本次确认只授权派工，不会自动开启完全访问。修改权限后请重新确认新任务，已有工作会话和任务授权不会自动变更。</p>
    <TaskConsent disabled={busy || !eligible} {...{ consent, setConsent, independentReview, setIndependentReview }} />
    <footer>
      <Button disabled={busy || !consent || !projectPath || !eligible} onClick={() => {
        if (!busy && consent && projectPath && eligible) onConfirm(sessionId || null, independentReview);
      }}>确认并派工</Button>
      <Button disabled={busy} onClick={onDiscard}>丢弃提案</Button>
    </footer>
  </article>;
}

export function TaskConsent({ disabled, consent, setConsent, independentReview, setIndependentReview }: {
  disabled: boolean;
  consent: boolean;
  setConsent: (value: boolean) => void;
  independentReview: boolean;
  setIndependentReview: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return <>
    <label className="assistant-consent">
      <input name="independentReview" type="checkbox" disabled={disabled} checked={independentReview} onChange={event => {
        setIndependentReview(event.target.checked);
        setConsent(false);
      }} />
      <span>{t("assistantPanel.independentReview", { defaultValue: "独立评审（可选）" })}<br /><small>{t("assistantPanel.reviewHint", { defaultValue: "执行结束后，另开会话进行只读核验，再交给你验收。" })}</small></span>
    </label>
    <label className="assistant-consent">
      <input name="consent" type="checkbox" disabled={disabled} checked={consent} onChange={event => setConsent(event.target.checked)} />
      {t("assistantPanel.taskConsent", { defaultValue: "授权按以上选择在所选目录内后台派工，最长 24 小时、最多 8 次。新会话沿用助理的权限上限和模型，未配置时使用应用默认模型。复用会话保留原模型。" })}
    </label>
  </>;
}
