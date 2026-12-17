import { useTranslation } from "react-i18next";
import { useState } from "react";
import type { AssistantSnapshot, ThinkingLevel } from "@asterdesk/shared";
import { Button } from "./ui";
import "./assistant-proposal.css";

export type ProposalModelChoice = {
  key: string;
  label: string;
  thinkingLevels: ThinkingLevel[];
  isDefault?: boolean;
};

export type ProposalConfirmOptions = {
  startAt?: number | null;
  modelKey?: string | null;
  thinkingLevel?: ThinkingLevel | null;
};

function toLocalDateTimeValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultScheduledLocalValue(): string {
  const next = new Date(Date.now() + 60 * 60_000);
  next.setSeconds(0, 0);
  return toLocalDateTimeValue(next.getTime());
}

function permissionLabel(mode?: string): string {
  if (mode === "auto") return "完全自动 (auto)";
  if (mode === "accept-edits") return "自动允许编辑 (accept-edits)";
  return "每次询问 (ask)";
}

function thinkingLabel(level: string): string {
  switch (level) {
    case "off": return "关闭 (off)";
    case "minimal": return "极轻 (minimal)";
    case "low": return "轻度 (low)";
    case "medium": return "中等 (medium)";
    case "high": return "深度 (high)";
    case "xhigh": return "极深 (xhigh)";
    default: return level;
  }
}

export function ProposalCard({ proposal: p, projectPath, busy, models, permissionMode, embedded = false, onConfirm, onDiscard }: {
  proposal: NonNullable<AssistantSnapshot["proposals"]>[number];
  projectPath?: string;
  busy: boolean;
  models?: ProposalModelChoice[];
  permissionMode?: "ask" | "accept-edits" | "auto";
  embedded?: boolean;
  onConfirm: (sessionId: string | null, independentReview: boolean, options?: ProposalConfirmOptions) => void;
  onDiscard: () => void;
}) {
  const [consent, setConsent] = useState(false);
  const [independentReview, setIndependentReview] = useState(false);
  const [sessionId, setSessionId] = useState(p.sessionId ?? "");
  const [scheduled, setScheduled] = useState(typeof p.startAt === "number");
  const [startAtInput, setStartAtInput] = useState(
    typeof p.startAt === "number" ? toLocalDateTimeValue(p.startAt) : defaultScheduledLocalValue(),
  );
  const [modelKey, setModelKey] = useState(p.modelKey ?? "");
  const [thinkingLevel, setThinkingLevel] = useState<string>(p.thinkingLevel ?? "");
  const candidates = p.candidates ?? [];
  const selected = candidates.find(candidate => candidate.sessionId === sessionId);
  const eligible = !sessionId || !!selected?.reusable;
  const parsedStartAt = scheduled ? Date.parse(startAtInput) : undefined;
  const scheduleValid = !scheduled || (Number.isFinite(parsedStartAt) && (parsedStartAt as number) > Date.now());
  const modelList = models ?? [];
  const selectedModel = modelList.find(m => m.key === modelKey);
  const thinkingChoices: ThinkingLevel[] = selectedModel
    ? selectedModel.thinkingLevels
    : (["off", "minimal", "low", "medium", "high", "xhigh"] as ThinkingLevel[]);
  const effectivePermission = permissionMode ?? "ask";
  const showAskScheduleWarning = scheduled && effectivePermission === "ask";
  const canConfirm = !busy && consent && !!projectPath && eligible && scheduleValid;

  return <article className={`assistant-task assistant-proposal${embedded ? " assistant-proposal-embedded" : ""}`}>
    {!embedded && (
      <header>
        <strong>{p.title}</strong>
        <span>{scheduled ? "等待你确认 · 预约定时派工（未派工）" : "等待你确认 · 未派工"}</span>
      </header>
    )}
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
    <div className="assistant-proposal-schedule">
      <div className="assistant-proposal-schedule-toggle" role="group" aria-label="触发方式">
        <button
          type="button"
          className={`assistant-proposal-mode-btn${!scheduled ? " is-active" : ""}`}
          disabled={busy}
          onClick={() => { if (scheduled) { setScheduled(false); setConsent(false); } }}
        >立即派工</button>
        <button
          type="button"
          className={`assistant-proposal-mode-btn${scheduled ? " is-active" : ""}`}
          disabled={busy}
          onClick={() => { if (!scheduled) { setScheduled(true); setConsent(false); } }}
        >定时派工</button>
      </div>
      {scheduled && (
        <label className="assistant-proposal-field">
          <span>预定触发时间（错过 30 分钟内自动补跑，超时改为提醒确认）</span>
          <input
            type="datetime-local"
            name="startAt"
            aria-label="预定触发时间"
            disabled={busy}
            value={startAtInput}
            onChange={event => { setStartAtInput(event.target.value); setConsent(false); }}
          />
          {!scheduleValid && <small className="assistant-proposal-field-error">请选择未来的时间点（7 天内）</small>}
        </label>
      )}
    </div>
    {sessionId ? (
      <p className="assistant-proposal-reuse-note">复用已有会话时，将沿用该会话当前的模型与思考强度。</p>
    ) : (
      <div className="assistant-proposal-model-grid">
        {modelList.length > 0 && (
          <label className="assistant-proposal-field">
            <span>执行模型</span>
            <select aria-label="执行模型" disabled={busy} value={modelKey} onChange={event => {
              const nextKey = event.target.value;
              setModelKey(nextKey);
              const nextModel = modelList.find(m => m.key === nextKey);
              if (thinkingLevel && nextModel && !nextModel.thinkingLevels.includes(thinkingLevel as ThinkingLevel)) {
                setThinkingLevel("");
              }
              setConsent(false);
            }}>
              <option value="">继承助手当前模型</option>
              {modelKey && !selectedModel && <option value={modelKey}>{modelKey}</option>}
              {modelList.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
          </label>
        )}
        {(modelList.length > 0 || thinkingLevel) && (
          <label className="assistant-proposal-field">
            <span>思考强度</span>
            <select aria-label="思考强度" disabled={busy} value={thinkingLevel} onChange={event => {
              setThinkingLevel(event.target.value); setConsent(false);
            }}>
              <option value="">继承助手当前思考强度</option>
              {thinkingChoices.map(lvl => <option key={lvl} value={lvl}>{thinkingLabel(lvl)}</option>)}
            </select>
          </label>
        )}
      </div>
    )}
    <p className="assistant-proposal-perm-summary">当前权限上限：<strong>{permissionLabel(effectivePermission)}</strong>（可在「助手设置 → 模型与权限」中调整；修改后需重新确认新任务）。</p>
    {showAskScheduleWarning && (
      <p className="assistant-proposal-warning" role="note">
        当前助手权限为「每次询问」，夜间无人值守时修改文件或执行命令会暂停等待审批；如需无人值守自动推进，建议先调为「自动允许编辑」或「完全自动」后再确认。
      </p>
    )}
    <TaskConsent disabled={busy || !eligible || !scheduleValid} {...{ consent, setConsent, independentReview, setIndependentReview }} />
    <footer>
      <Button disabled={!canConfirm} onClick={() => {
        if (!canConfirm) return;
        const options: ProposalConfirmOptions = {
          startAt: scheduled && Number.isFinite(parsedStartAt) ? (parsedStartAt as number) : null,
          modelKey: !sessionId && modelKey ? modelKey : null,
          thinkingLevel: !sessionId && thinkingLevel ? (thinkingLevel as ThinkingLevel) : null,
        };
        onConfirm(sessionId || null, independentReview, options);
      }}>{scheduled ? "确认并预约定时派工" : "确认并派工"}</Button>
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
      {t("assistantPanel.taskConsent", { defaultValue: "授权按以上选择在所选目录内后台派工，最长 24 小时、最多 8 次。新会话沿用助手的权限上限和模型，未配置时使用应用默认模型。复用会话保留原模型。" })}
    </label>
  </>;
}
