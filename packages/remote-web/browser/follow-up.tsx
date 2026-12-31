import { clock, fitsDay } from "./follow-up-time";
import { useEffect, useState } from "react";
import {
  DEFAULT_FOLLOW_UP_SETTINGS, isFollowUpSettings,
  type AssistantFollowUpSettings, type AssistantSeriesPolicyView, type RemoteAssistantCommand,
} from "@asterdesk/shared";

type Settings = AssistantFollowUpSettings;

function offsets(settings: Settings) {
  const { rounds, firstMinutes, finalMinutes, cutoffMinutes } = settings;
  const minutes = rounds === 1 ? firstMinutes : `${firstMinutes} 和 ${finalMinutes}`;
  return `最多 ${rounds} 次 · 第 ${minutes} 分钟跟进，第 ${cutoffMinutes} 分钟截止`;
}

function unchanged(a: Settings, b: Settings) {
  return a.rounds === b.rounds && a.firstMinutes === b.firstMinutes &&
    a.finalMinutes === b.finalMinutes && a.cutoffMinutes === b.cutoffMinutes;
}

function FollowUpEditor({ initial, timeZone, dueAt, changing, disabled, cancel, submit }: {
  initial: Settings;
  timeZone: string;
  dueAt?: number;
  changing?: boolean;
  disabled?: boolean;
  cancel(): void;
  submit(value: Settings): void;
}) {
  const [draft, setDraft] = useState(initial);
  const { rounds, firstMinutes, finalMinutes, cutoffMinutes } = draft;
  const settings = rounds === 1 ? { ...draft, finalMinutes: firstMinutes } : draft;
  const valid = isFollowUpSettings(settings);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (dueAt !== undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [dueAt]);
  const start = dueAt ?? now;
  const fits = valid && fitsDay(start, cutoffMinutes, timeZone);
  const at = (minutes: number) => clock(start + minutes * 60_000, timeZone);
  const field = (label: string, key: "firstMinutes" | "finalMinutes" | "cutoffMinutes") =>
    <label>{label}<input name={key} type="number" inputMode="numeric" min="5" max="720" step="1" required
      value={draft[key] || ""} onChange={event => setDraft({ ...draft, [key]: Number(event.target.value) })}/></label>;
  return <fieldset className="ah-follow-editor" disabled={disabled}>
    <legend>{dueAt === undefined ? "仅本次 · 从现在算起" : "未来每次 · 从实际送达算起"}</legend>
    <div className="ah-follow-fields">
      <label>跟进次数<select name="rounds" value={rounds} onChange={event => setDraft({ ...draft, rounds: event.target.value === "1" ? 1 : 2 })}>
        <option value="1">1 次</option><option value="2">2 次</option>
      </select></label>
      {field("首次（分）", "firstMinutes")}
      {rounds === 2 && field("末次（分）", "finalMinutes")}
      {field("截止（分）", "cutoffMinutes")}
    </div>
    <div role="status">
      <div>桌面时区：{timeZone} · 不跨天</div>
      {!valid ? <div className="ah-follow-warning">请填 5–720 的整数分钟，跟进之间和最后一次至截止至少间隔 5 分钟。</div>
        : !fits ? <div className="ah-follow-warning">截止须早于桌面当地午夜，请缩短时间或检查时区。</div>
        : <><div>{offsets(settings)}</div>
          <div>{dueAt === undefined ? "按现在" : "按下期准时送达"} {at(0)} 预览：{at(firstMinutes)}{rounds === 2 && `、${at(finalMinutes)}`} 跟进，{at(cutoffMinutes)} 截止。</div></>}
    </div>
    <div>未打卡时发到个人助手对话，并按桌面设置通知。打卡或跳过即停，撤销打卡不会恢复。延后将下次跟进改到 10 分钟后。</div>
    {dueAt !== undefined && <div>跨天或时区变化时不跟进。修改提醒会撤销周期跟进。</div>}
    {changing && <div className="ah-follow-warning">更改会停止旧策略正在进行的自动跟进，新策略从未来下一期开始，不影响单独授权的跟进。</div>}
    <div className="ah-reminder-actions">
      <button type="button" className="assistant-action-chip" onClick={cancel}>{changing ? "取消更改" : "暂不开启"}</button>
      <button type="button" className="assistant-action-chip ah-primary" disabled={!fits || (changing && unchanged(settings, initial))}
        onClick={() => submit(settings)}>{changing ? "确认更改" : "确认开启"}</button>
    </div>
  </fieldset>;
}

export function ManualFollowUp({ timeZone, disabled, submit }: {
  timeZone: string; disabled: boolean; submit(settings: Settings): void;
}) {
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" className="assistant-action-chip" disabled={disabled}
    onClick={() => setOpen(true)}>开启跟进</button>;
  return <FollowUpEditor timeZone={timeZone} initial={DEFAULT_FOLLOW_UP_SETTINGS} disabled={disabled}
    cancel={() => setOpen(false)} submit={settings => { setOpen(false); submit(settings); }}/>;
}

export function SeriesFollowUp({ dueAt, policy, execute }: {
  dueAt: number; policy: AssistantSeriesPolicyView; execute(input: RemoteAssistantCommand): Promise<boolean>;
}) {
  // A refresh invalidates consent, even if the displayed schedule still looks the same.
  const [review, setReview] = useState<AssistantSeriesPolicyView>();
  const { id, revision, policyRevision, timeZone, enabled, settings } = policy;
  const submit = (enable: boolean, next?: Settings) => {
    setReview(undefined);
    const target = { id, revision, policyRevision, timeZone, requestId: "mobile-series-" + crypto.getRandomValues(new Uint32Array(4)).join("-") };
    void execute(enable
      ? { action: "setReminderSeriesPolicy", ...target, enabled: true, ...(next && { settings: next }) }
      : { action: "setReminderSeriesPolicy", ...target, enabled: false });
  };
  return <div className="ah-series">
    <p className="ah-reminder-hint">{enabled ? "周期跟进已开启" : "可选周期跟进"} · 时区：{timeZone}{enabled && " · 修改提醒会撤销跟进"}</p>
    {enabled && settings && <p className="ah-reminder-hint">实际送达后，{offsets(settings)} · 个人助手对话，按设置通知</p>}
    {review === policy && settings ? <FollowUpEditor initial={settings} timeZone={timeZone} dueAt={dueAt} changing={enabled}
      cancel={() => setReview(undefined)} submit={next => submit(true, next)}/> : <>
      {review === policy && <p className="ah-reminder-hint" role="status">
        未来每次送达后，若未打卡，助手会在 30 和 110 分钟后通过助手对话跟进，最多 2 次，120 分钟后截止。不跨天，时区不同时不跟进。修改提醒会撤销跟进。
      </p>}
      <div className="ah-reminder-actions">
        {enabled ? <>
          {settings && <button type="button" onClick={() => setReview(policy)}>更改跟进</button>}
          <button type="button" onClick={() => submit(false)}>{settings ? "只停自动跟进" : "撤销周期跟进"}</button>
        </> : review === policy ? <>
          <button type="button" onClick={() => setReview(undefined)}>暂不开启</button>
          <button type="button" className="ah-primary" onClick={() => submit(true)}>确认开启</button>
        </> : <button type="button" onClick={() => setReview(policy)}>开启周期跟进</button>}
      </div>
    </>}
  </div>;
}
