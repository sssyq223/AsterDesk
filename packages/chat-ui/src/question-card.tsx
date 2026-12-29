import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { questionAnswerValues, normalizeChoiceDetails, type AskToolQuestion } from "@asterdesk/shared";
import { Button } from "./button.js";
import { SharedChatView } from "./shared-chat-view.js";
import type { Translate } from "./transcript.js";

type ImageState = "loading" | "loaded" | "failed";
function ChoiceImage({ url, label, state = "loading", onState, t }: {
  url: string; label: string; state?: ImageState; onState(state: ImageState): void; t: Translate;
}) {
  // Mounted only for the visible candidate after explicitly opening the dialog.
  // Image viewing is independent of whether answer controls are locked.
  return <div className="asktool-choice-image" aria-busy={state === "loading"}>
    {state === "failed" ? <span role="status">{t("askTool.imageUnavailable")}</span>
      : <>
        {state === "loading" && <span role="status">{t("askTool.imageLoading")}</span>}
        <img src={url} alt={label} referrerPolicy="no-referrer" onLoad={() => onState("loaded")} onError={() => onState("failed")} />
      </>}
  </div>;
}

/** Native top-layer dialog escapes composer clipping and makes the background inert. */
function ChoiceDialog({ titleId, onClose, onMove, children }: {
  titleId: string; onClose(): void; onMove(direction: number): void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>(".asktool-dialog-close")?.focus({ preventScroll: true });
    document.body.style.overflow = "hidden";
    return () => {
      dialog.close();
      document.body.style.overflow = overflow;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} className="asktool-dialog chat-ui" aria-modal="true" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
    onKeyDown={event => {
      // Keep composer/global shortcuts out of this local interaction.
      event.stopPropagation();
      if (event.key === "Tab") {
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]',
        )).filter(element => element.getClientRects().length > 0);
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]') ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        onMove(event.key === "ArrowLeft" ? -1 : 1);
      }
    }}>{children}</dialog>;
}

type DraftAnswer = { values: string[]; customSelected: boolean; customText: string; skipped: boolean };
/** Ephemeral interaction state. Hosts may retain it for the exact pending request only. */
export type QuestionCardDraft = {
  index: number;
  drafts: DraftAnswer[];
  positions: Record<number, number>;
};
type QuestionCardProps = {
  request: { requestId: string; questions: AskToolQuestion[] }; queued?: number; t: Translate;
  /** Host-selected layout; option metadata does not override an inline surface. */
  presentation?: "inline" | "comparison";
  /** Controlled together; omitted by standalone cards and immutable history. */
  draft?: QuestionCardDraft;
  onDraftChange?: (update: (previous: QuestionCardDraft) => QuestionCardDraft) => void;
  onSubmit(answers: Array<string[] | null>): Promise<void>; onError(error: unknown): void; disabled?: boolean;
};
export type DecisionReceiptProps = {
  request: { requestId: string; questions: AskToolQuestion[] };
  answers: Array<string[] | null> | null;
  status: "answered" | "unanswered" | "interrupted";
  /** Open only after an explicit history click has hydrated exact details. */
  initiallyOpen?: boolean;
  t: Translate;
};
type QuestionCardStateProps = Omit<QuestionCardProps, "onSubmit" | "onError"> &
  Partial<Pick<QuestionCardProps, "onSubmit" | "onError">> & {
    history?: Pick<DecisionReceiptProps, "answers" | "status">;
    initiallyOpen?: boolean;
  };
export function decisionLabel(status: DecisionReceiptProps["status"], t: Translate) {
  switch (status) {
    case "answered": return t("askTool.decisionAnswered", { defaultValue: "Answered" });
    case "unanswered": return t("askTool.decisionUnanswered", { defaultValue: "Unanswered" });
    case "interrupted": return t("askTool.decisionInterrupted", { defaultValue: "Not confirmed" });
  }
}

/** Immutable transcript receipt: deliberately accepts no resolution callbacks. */
export function DecisionReceipt({ request, answers, status, t, initiallyOpen = false }: DecisionReceiptProps) {
  return <QuestionCardState key={JSON.stringify([request, answers, status])}
    request={request} t={t} history={{ answers, status }} initiallyOpen={initiallyOpen} />;
}
const CUSTOM_OPTION = "__asktool_custom__";
const currentValues = (draft: DraftAnswer): string[] =>
  questionAnswerValues(draft.values, draft.customText, draft.customSelected);

export function QuestionCard(props: QuestionCardProps) {
  // A request replacement must never inherit a previous request's drafts or modal.
  return <QuestionCardState key={JSON.stringify([props.request.requestId, props.request.questions])} {...props} />;
}

function QuestionCardState({ request, queued = 0, t, onSubmit, onError, disabled = false, history, initiallyOpen = false, presentation = "comparison", draft, onDraftChange }: QuestionCardStateProps) {
  const [localDraft, setLocalDraft] = useState<QuestionCardDraft>(() => ({
    index: 0, positions: {}, drafts: request.questions.map(() => ({
      values: [], customSelected: false, customText: "", skipped: false,
    })),
  }));
  const { index, drafts, positions } = !history && draft ? draft : localDraft;
  const changeDraft = !history && onDraftChange ? onDraftChange : setLocalDraft;
  const setIndex = (index: number) => changeDraft(previous => ({ ...previous, index }));
  const setDrafts = (update: DraftAnswer[] | ((previous: DraftAnswer[]) => DraftAnswer[])) =>
    changeDraft(previous => ({ ...previous, drafts: typeof update === "function" ? update(previous.drafts) : update }));
  const setPositions = (update: (previous: Record<number, number>) => Record<number, number>) =>
    changeDraft(previous => ({ ...previous, positions: update(previous.positions) }));
  const [resolving, setResolving] = useState(false);
  const submitting = useRef(false);
  const alive = useRef(true);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [open, setOpen] = useState(Boolean(history && initiallyOpen));
  const [images, setImages] = useState<Record<string, ImageState>>({});
  const titleId = useId();
  const current = request.questions[index];
  const currentDraft = drafts[index];
  const details = useMemo(() => normalizeChoiceDetails(current?.optionDetails, current?.options ?? []), [current]);
  const rich = presentation === "comparison" && !!details?.length;
  // Historical values are read directly, never normalized into editable drafts.
  const recorded = history?.status !== "interrupted" ? history?.answers?.[index] ?? [] : [];
  const initialCandidate = history ? Math.max(0, current?.options.findIndex(option => recorded.includes(option)) ?? 0) : 0;
  const candidate = positions[index] ?? initialCandidate;
  const detailRef = useRef<HTMLDivElement>(null);
  const previousPosition = useRef({ index, candidate });
  useLayoutEffect(() => {
    const changed = previousPosition.current.index !== index || previousPosition.current.candidate !== candidate;
    previousPosition.current = { index, candidate };
    const dialog = detailRef.current?.closest("dialog");
    if (!dialog) return;
    dialog.scrollTop = 0;
    // Navigation can move a focused footer below the viewport. Repair only that
    // hidden focus; initial opening still belongs to the dialog's close button.
    const active = document.activeElement;
    if (!changed || !active || !dialog.contains(active)) return;
    const bounds = dialog.getBoundingClientRect(), focus = active.getBoundingClientRect();
    if (focus.bottom <= Math.max(0, bounds.top) || focus.top >= Math.min(window.innerHeight, bounds.bottom) ||
      focus.right <= Math.max(0, bounds.left) || focus.left >= Math.min(window.innerWidth, bounds.right)) {
      detailRef.current?.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true });
    }
  }, [index, candidate]);
  const locked = !!history || resolving || disabled;
  const browsingLocked = !history && locked;
  const statuses = useMemo(() => history ? request.questions.map((_, questionIndex) =>
    history.answers === null || history.status === "interrupted" ? "interrupted" as const
      : history.answers[questionIndex]?.length ? "answered" as const : "unanswered" as const)
    : drafts.map(draft => draft.skipped ? "skipped" as const
      : currentValues(draft).length > 0 ? "answered" as const : "unanswered" as const), [drafts, history, request.questions]);
  if (!current || !currentDraft) return null;

  const changeQuestion = (value: number) => {
    if (browsingLocked || value < 0 || value >= request.questions.length) return;
    if (!history) setOpen(false);
    setIndex(value);
  };
  const move = (direction: number) => {
    if (browsingLocked) return;
    // Keep focus in the dialog when a source/image disappears or an edge arrow becomes disabled.
    if (detailRef.current && (detailRef.current.contains(document.activeElement) ||
      document.activeElement?.closest(".asktool-candidate-nav button"))) detailRef.current.focus({ preventScroll: true });
    setPositions(previous => ({ ...previous, [index]: Math.max(0, Math.min(current.options.length - 1, (previous[index] ?? initialCandidate) + direction)) }));
  };
  const setCandidate = (value: number) => {
    if (browsingLocked) return;
    setPositions(previous => ({ ...previous, [index]: Math.max(0, Math.min(current.options.length - 1, value)) }));
  };
  const updateDraft = (update: (draft: DraftAnswer) => DraftAnswer) => {
    if (locked) return;
    setDrafts(previous => previous.map((draft, draftIndex) => draftIndex === index ? update(draft) : draft));
  };
  const selectOption = (option: string) => updateDraft(draft => {
    if (option === CUSTOM_OPTION) return {
      ...draft, customSelected: !draft.customSelected, skipped: false,
      ...(current.multiSelect ? {} : { values: [] }),
    };
    if (current.multiSelect) return {
      ...draft, values: draft.values.includes(option) ? draft.values.filter(value => value !== option) : [...draft.values, option], skipped: false,
    };
    return { ...draft, values: [option], customSelected: false, customText: "", skipped: false };
  });
  const answers = (nextDrafts = drafts): Array<string[] | null> => nextDrafts.map(draft => {
    const values = currentValues(draft);
    return values.length > 0 && !draft.skipped ? values : null;
  });
  const submit = async (nextDrafts = drafts, explicitAnswers?: Array<string[] | null>) => {
    if (submitting.current || locked || !onSubmit) return;
    submitting.current = true;
    setResolving(true);
    try {
      await onSubmit(explicitAnswers ?? answers(nextDrafts));
    } catch (error) {
      if (!alive.current) return;
      submitting.current = false;
      setResolving(false);
      onError?.(error);
    }
  };
  const next = () => {
    if (locked) return;
    const nextDrafts = drafts.map((draft, draftIndex) => draftIndex === index && currentValues(draft).length === 0
      ? { ...draft, skipped: true } : draft);
    setDrafts(nextDrafts);
    if (index === request.questions.length - 1) void submit(nextDrafts);
    else changeQuestion(index + 1);
  };
  const skip = () => {
    if (locked) return;
    const nextDrafts = drafts.map((draft, draftIndex) => draftIndex === index
      ? { ...draft, skipped: true, values: [], customSelected: false } : draft);
    setDrafts(nextDrafts);
    if (index === request.questions.length - 1) void submit(nextDrafts);
    else changeQuestion(index + 1);
  };

  const header = <>
    <div className="asktool-card-header">
      <span className="asktool-card-eyebrow">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M9.6 9.4a2.5 2.5 0 1 1 3.6 2.3c-.8.4-1.2.9-1.2 1.8" />
          <path d="M12 16.6h.01" />
        </svg>
        <span className="asktool-card-title" role="status" aria-live="polite">
          {rich ? `${t("askTool.eyebrow")} · ${t("askTool.comparisonEyebrow")}` : t("askTool.eyebrow")}
          {request.questions.length > 1 ? <span className="asktool-card-progress"> · {t("askTool.progress", { current: index + 1, total: request.questions.length })}</span> : null}
          {queued > 0 ? <span className="asktool-card-progress"> · {t("askTool.queued", { count: queued })}</span> : null}
        </span>
      </span>
      <button type="button" className="asktool-decline" aria-label={t("askTool.decline")} title={t("askTool.decline")} disabled={locked}
        onClick={() => void submit(drafts, request.questions.map(() => null))}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </div>
    <h3 className="asktool-question">{current.question}</h3>
  </>;
  const indicators = request.questions.length > 1 && <div className="asktool-indicators" aria-label={t("askTool.indicatorLabel")}>
    {statuses.map((status, statusIndex) => <button key={`${request.requestId}-${statusIndex}`} type="button"
      className={`asktool-indicator ${status} ${statusIndex === index ? "current" : ""}`}
      aria-label={history ? `${t("askTool.questionNumber", { number: statusIndex + 1 })}: ${decisionLabel(status === "skipped" ? "unanswered" : status, t)}`
        : t(`askTool.status.${status}`, { number: statusIndex + 1 })}
      aria-current={statusIndex === index ? "step" : undefined} disabled={browsingLocked} onClick={() => changeQuestion(statusIndex)} />)}
  </div>;
  const optionButton = (option: string, custom = false) => {
    const selected = custom ? currentDraft.customSelected : currentDraft.values.includes(option);
    return <button type="button" disabled={locked}
      className={`asktool-option chat-choice-button ${custom ? "asktool-custom-option" : ""} ${selected ? "selected" : ""}`}
      aria-pressed={current.multiSelect ? selected : undefined} aria-checked={selected}
      role={current.multiSelect ? "checkbox" : "radio"} onClick={() => selectOption(custom ? CUSTOM_OPTION : option)}>
      <span className="asktool-option-num" aria-hidden="true">{custom
        ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z" /><path d="M13.5 6.5l3 3" /></svg>
        : current.options.indexOf(option) + 1}</span>
      <SharedChatView kind="choice" label={option} selected={selected} multiple={current.multiSelect} />
    </button>;
  };
  const customInput = <label className="asktool-reply">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z" /><path d="M13.5 6.5l3 3" /></svg>
    <input className="asktool-custom-input" value={currentDraft.customText}
      placeholder={t("askTool.customPlaceholder")} aria-label={t("askTool.customOption")} disabled={locked}
      onKeyDown={event => {
        if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault(); event.stopPropagation();
        if (!locked && !event.repeat && currentValues(currentDraft).length > 0) next();
      }}
      onChange={event => {
        const customText = event.target.value;
        const customSelected = customText.trim().length > 0;
        updateDraft(draft => ({ ...draft, customText, customSelected, skipped: false,
          ...(customSelected && !current.multiSelect ? { values: [] } : {}) }));
      }} />
  </label>;
  const actions = <div className="asktool-card-actions">
    {rich && index > 0 && <Button variant="ghost" disabled={locked} onClick={() => changeQuestion(index - 1)}>{t("askTool.backQuestion")}</Button>}
    <Button variant="ghost" disabled={locked} onClick={skip}>{t("askTool.skip")}</Button>
    <Button variant="primary" className="chat-action chat-action-primary" disabled={locked} onClick={next}>
      {resolving && rich ? t("askTool.submitting") : index === request.questions.length - 1 ? t("askTool.submit") : t("askTool.next")}
    </Button>
  </div>;
  const chosen = t("askTool.chosenCount", { count: currentValues(currentDraft).length });
  const option = current.options[candidate];
  const detail = details?.find(item => item.option === option);
  const imageKey = `${index}:${candidate}:${detail?.imageUrl}`;

  const dialog = open && <ChoiceDialog titleId={titleId} onClose={() => setOpen(false)} onMove={move}>
    <div className="asktool-dialog-heading">
      <h2 id={titleId}>{current.question}</h2>
      <button type="button" className="asktool-dialog-close" aria-label={t("askTool.closeChoices")} onClick={() => setOpen(false)} autoFocus>×</button>
    </div>
    <div className="asktool-compare-tabs" aria-label={t("askTool.comparisonEyebrow")}>
      {current.options.map((value, optionIndex) => <button key={value} type="button"
        className={`asktool-compare-tab${optionIndex === candidate ? " is-active" : ""}`}
        aria-pressed={optionIndex === candidate} disabled={browsingLocked}
        onClick={() => setCandidate(optionIndex)}>{value}</button>)}
    </div>
    <div className="asktool-candidate-nav">
      <button type="button" aria-label={t("askTool.previousCandidate")} disabled={browsingLocked || candidate === 0} onClick={() => move(-1)}>←</button>
      <div className="asktool-candidate-detail" ref={detailRef} tabIndex={0} role="region" aria-label={option}>
        <h3 tabIndex={-1}>{option}</h3>
        {history && recorded.includes(option) && <span className="asktool-recorded-badge">{t("askTool.recordedAnswer", { defaultValue: "Recorded answer" })}</span>}
        <div className={`asktool-choice-content${detail?.imageUrl ? " asktool-choice-content-with-image" : ""}`}>
          {detail?.imageUrl && <ChoiceImage key={imageKey} url={detail.imageUrl} label={option} state={images[imageKey]} t={t}
            onState={state => setImages(previous => ({ ...previous, [imageKey]: state }))} />}
          <div className="asktool-choice-copy">
            {detail?.description && <p>{detail.description}</p>}
            {detail?.facts?.length ? <dl>{detail.facts.map((fact, i) => <div key={i}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl> : null}
            {detail?.sourceUrl && <a href={detail.sourceUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("askTool.viewSource")} <span aria-hidden="true">↗</span></a>}
          </div>
        </div>
      </div>
      <button type="button" aria-label={t("askTool.nextCandidate")} disabled={browsingLocked || candidate >= current.options.length - 1} onClick={() => move(1)}>→</button>
    </div>
    <div className="asktool-dialog-footer">
      {history ? <>
        <div className="asktool-history-status" role="status">
          {decisionLabel(statuses[index] === "skipped" ? "unanswered" : statuses[index], t)}
          <span>{t("askTool.decisionReadOnly", { defaultValue: "Read-only history" })}</span>
        </div>
        {recorded.length > 0 && <ul className="asktool-recorded-answers" aria-label={t("askTool.recordedAnswer", { defaultValue: "Recorded answer" })}>
          {recorded.map((value, answerIndex) => <li key={answerIndex} className="asktool-recorded-answer">
            {!current.options.includes(value) && <span className="asktool-recorded-custom">{t("askTool.customOption")}</span>}
            <span className="asktool-recorded-value">{value}</span>
          </li>)}
        </ul>}
        <div className="asktool-selection-summary">
          <span className="asktool-candidate-position" role="status" aria-live="polite">{t("askTool.candidatePosition", { current: candidate + 1, total: current.options.length })}</span>
          {request.questions.length > 1 && <span>{t("askTool.progress", { current: index + 1, total: request.questions.length })}</span>}
        </div>
        {indicators}
        {request.questions.length > 1 && <nav className="asktool-history-navigation" aria-label={t("askTool.indicatorLabel")}>
          <button type="button" disabled={index === 0} onClick={() => changeQuestion(index - 1)}>{t("askTool.backQuestion")}</button>
          <button type="button" disabled={index === request.questions.length - 1} onClick={() => changeQuestion(index + 1)}>{t("askTool.nextQuestion", { defaultValue: "Next question" })}</button>
        </nav>}
      </> : <>
        <div className="asktool-dialog-selection" role={current.multiSelect ? "group" : "radiogroup"} aria-label={t("askTool.title")}>
          {optionButton(option)}{optionButton(t("askTool.customOption"), true)}
        </div>
        {customInput}
        <div className="asktool-selection-summary">
          <span className="asktool-candidate-position" role="status" aria-live="polite">{t("askTool.candidatePosition", { current: candidate + 1, total: current.options.length })}</span>
          <span role="status">{chosen}</span><span>{t("askTool.selectionHint")}</span>
          <button type="button" className="asktool-decline" disabled={locked} onClick={() => void submit(drafts, request.questions.map(() => null))}>{t("askTool.decline")}</button>
        </div>
        {actions}
      </>}
    </div>
  </ChoiceDialog>;

  if (history) return <div className="asktool-decision-receipt chat-ui" data-status={history.answers === null ? "interrupted" : history.status}>
    <button type="button" className="asktool-decision-trigger" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <svg className="asktool-decision-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <rect x="4" y="3" width="16" height="18" rx="3" /><path d="m8 9 2 2 4-4M8 16h8" />
      </svg>
      <span className="asktool-decision-title">{request.questions[0].question}</span>
      <span className="asktool-decision-status">{decisionLabel(history.answers === null ? "interrupted" : history.status, t)}</span>
      <svg className="asktool-decision-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
    </button>
    {dialog}
  </div>;

  if (rich) return <section className="asktool-card asktool-card-compact chat-ui chat-confirm-card" role="region" aria-label={t("askTool.title")} aria-busy={resolving}>
    {header}{indicators}
    <div className="asktool-stack">
      <span className="asktool-stack-layer asktool-stack-layer-far" aria-hidden="true" />
      <span className="asktool-stack-layer asktool-stack-layer-near" aria-hidden="true" />
      <button type="button" className="asktool-stack-front" aria-haspopup="dialog" aria-expanded={open} disabled={locked} onClick={() => setOpen(true)}>
        <span className="asktool-stack-meta">{t("askTool.candidateCount", { count: current.options.length })}<span>{chosen}</span></span>
        <span className="asktool-stack-chips">
          {current.options.slice(0, 3).map(value => <span key={value} className="asktool-stack-chip">{value}</span>)}
          {current.options.length > 3 ? <span className="asktool-stack-chip asktool-stack-chip-more">{`+${current.options.length - 3}`}</span> : null}
        </span>
        <span className="asktool-stack-open">{t("askTool.browseChoices")}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6" /></svg>
        </span>
      </button>
    </div>
    {dialog}
  </section>;

  return <section className="asktool-card chat-ui chat-confirm-card" role="region" aria-label={t("askTool.title")}>
    {header}{indicators}
    <div className="asktool-options" role={current.multiSelect ? "group" : "radiogroup"}>
      {current.options.map(value => <div key={value} className="asktool-choice">{optionButton(value)}</div>)}
    </div>
    <div className="asktool-card-foot">{customInput}{actions}</div>
  </section>;
}
