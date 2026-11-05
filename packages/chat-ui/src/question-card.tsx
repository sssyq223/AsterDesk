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
type QuestionCardProps = {
  request: { requestId: string; questions: AskToolQuestion[] }; queued?: number; t: Translate;
  onSubmit(answers: Array<string[] | null>): Promise<void>; onError(error: unknown): void; disabled?: boolean;
};
const CUSTOM_OPTION = "__asktool_custom__";
const currentValues = (draft: DraftAnswer): string[] =>
  questionAnswerValues(draft.values, draft.customText, draft.customSelected);

export function QuestionCard(props: QuestionCardProps) {
  // A request replacement must never inherit a previous request's drafts or modal.
  return <QuestionCardState key={JSON.stringify([props.request.requestId, props.request.questions])} {...props} />;
}

function QuestionCardState({ request, queued = 0, t, onSubmit, onError, disabled = false }: QuestionCardProps) {
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<DraftAnswer[]>(() => request.questions.map(() => ({
    values: [], customSelected: false, customText: "", skipped: false,
  })));
  const [resolving, setResolving] = useState(false);
  const submitting = useRef(false);
  const alive = useRef(true);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [open, setOpen] = useState(false);
  const [positions, setPositions] = useState<Record<number, number>>({});
  const [images, setImages] = useState<Record<string, ImageState>>({});
  const titleId = useId();
  const current = request.questions[index];
  const currentDraft = drafts[index];
  const details = useMemo(() => normalizeChoiceDetails(current?.optionDetails, current?.options ?? []), [current]);
  const rich = !!details?.length;
  const candidate = positions[index] ?? 0;
  const detailRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (detailRef.current) detailRef.current.scrollTop = 0; }, [index, candidate]);
  const locked = resolving || disabled;
  const statuses = useMemo(() => drafts.map(draft => draft.skipped ? "skipped" as const
    : currentValues(draft).length > 0 ? "answered" as const : "unanswered" as const), [drafts]);
  if (!current || !currentDraft) return null;

  const changeQuestion = (value: number) => {
    if (locked) return;
    setOpen(false);
    setIndex(value);
  };
  const move = (direction: number) => {
    if (locked) return;
    // Keep focus in the dialog when a source/image disappears or an edge arrow becomes disabled.
    if (detailRef.current && (detailRef.current.contains(document.activeElement) ||
      document.activeElement?.closest(".asktool-candidate-nav button"))) detailRef.current.focus({ preventScroll: true });
    setPositions(previous => ({ ...previous, [index]: Math.max(0, Math.min(current.options.length - 1, (previous[index] ?? 0) + direction)) }));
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
    if (submitting.current || locked) return;
    submitting.current = true;
    setResolving(true);
    try {
      await onSubmit(explicitAnswers ?? answers(nextDrafts));
    } catch (error) {
      if (!alive.current) return;
      submitting.current = false;
      setResolving(false);
      onError(error);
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

  const header = <div className="asktool-card-header">
    <div>
      <div className="asktool-card-title" role="status" aria-live="polite">{t("askTool.title")}</div>
      {(request.questions.length > 1 || queued > 0) && <div className="asktool-card-progress">
        {t("askTool.progress", { current: index + 1, total: request.questions.length })}
        {queued > 0 ? <span> · {t("askTool.queued", { count: queued })}</span> : null}
      </div>}
    </div>
    <button type="button" className="asktool-decline" disabled={locked}
      onClick={() => void submit(drafts, request.questions.map(() => null))}>{t("askTool.decline")}</button>
  </div>;
  const indicators = request.questions.length > 1 && <div className="asktool-indicators" aria-label={t("askTool.indicatorLabel")}>
    {statuses.map((status, statusIndex) => <button key={`${request.requestId}-${statusIndex}`} type="button"
      className={`asktool-indicator ${status} ${statusIndex === index ? "current" : ""}`}
      aria-label={t(`askTool.status.${status}`, { number: statusIndex + 1 })}
      aria-current={statusIndex === index ? "step" : undefined} disabled={locked} onClick={() => changeQuestion(statusIndex)} />)}
  </div>;
  const optionButton = (option: string, custom = false) => {
    const selected = custom ? currentDraft.customSelected : currentDraft.values.includes(option);
    return <button type="button" disabled={locked}
      className={`asktool-option chat-choice-button ${custom ? "asktool-custom-option" : ""} ${selected ? "selected" : ""}`}
      aria-pressed={current.multiSelect ? selected : undefined} aria-checked={selected}
      role={current.multiSelect ? "checkbox" : "radio"} onClick={() => selectOption(custom ? CUSTOM_OPTION : option)}>
      <SharedChatView kind="choice" label={option} selected={selected} multiple={current.multiSelect} />
    </button>;
  };
  const customInput = currentDraft.customSelected ? <input className="asktool-custom-input" value={currentDraft.customText}
    placeholder={t("askTool.customPlaceholder")} aria-label={t("askTool.customOption")} disabled={locked}
    onKeyDown={event => {
      if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault(); event.stopPropagation();
      if (!locked && !event.repeat && currentValues(currentDraft).length > 0) next();
    }}
    onChange={event => updateDraft(draft => ({ ...draft, customText: event.target.value, skipped: false }))} autoFocus /> : null;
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

  if (rich) return <section className="asktool-card asktool-card-compact chat-ui chat-confirm-card" role="region" aria-label={t("askTool.title")} aria-busy={resolving}>
    {header}{indicators}
    <div className="asktool-stack">
      <span className="asktool-stack-layer asktool-stack-layer-far" aria-hidden="true" />
      <span className="asktool-stack-layer asktool-stack-layer-near" aria-hidden="true" />
      <button type="button" className="asktool-stack-front" aria-haspopup="dialog" aria-expanded={open} disabled={locked} onClick={() => setOpen(true)}>
        <span className="asktool-stack-meta">{t("askTool.candidateCount", { count: current.options.length })}<span>{chosen}</span></span>
        <strong className="asktool-stack-title">{current.question}</strong>
        <span className="asktool-stack-summary">{currentDraft.customSelected ? currentDraft.customText || t("askTool.customOption")
          : currentDraft.values.length ? currentDraft.values.join(" · ") : current.options.join(" · ")}</span>
        <span className="asktool-stack-open">{t("askTool.browseChoices")}<span aria-hidden="true">↗</span></span>
      </button>
    </div>
    {open && <ChoiceDialog titleId={titleId} onClose={() => setOpen(false)} onMove={move}>
      <div className="asktool-dialog-heading">
        <div><div className="asktool-card-progress">{t("askTool.title")}{request.questions.length > 1 ? ` · ${t("askTool.progress", { current: index + 1, total: request.questions.length })}` : ""}</div>
          <h2 id={titleId}>{current.question}</h2></div>
        <button type="button" className="asktool-dialog-close" aria-label={t("askTool.closeChoices")} onClick={() => setOpen(false)} autoFocus>×</button>
      </div>
      <div className="asktool-candidate-nav">
        <button type="button" aria-label={t("askTool.previousCandidate")} disabled={locked || candidate === 0} onClick={() => move(-1)}>←</button>
        <span role="status" aria-live="polite">{t("askTool.candidatePosition", { current: candidate + 1, total: current.options.length })}</span>
        <button type="button" aria-label={t("askTool.nextCandidate")} disabled={locked || candidate === current.options.length - 1} onClick={() => move(1)}>→</button>
      </div>
      <div className="asktool-candidate-detail" ref={detailRef} tabIndex={0} role="region" aria-label={option}>
        <h3>{option}</h3>
        <div className="asktool-choice-content">
          {detail?.imageUrl && <ChoiceImage key={imageKey} url={detail.imageUrl} label={option} state={images[imageKey]} t={t}
            onState={state => setImages(previous => ({ ...previous, [imageKey]: state }))} />}
          {detail?.description && <p>{detail.description}</p>}
          {detail?.facts?.length ? <dl>{detail.facts.map((fact, i) => <div key={i}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl> : null}
          {detail?.sourceUrl && <a href={detail.sourceUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("askTool.viewSource")} <span aria-hidden="true">↗</span></a>}
        </div>
      </div>
      <div className="asktool-dialog-footer">
        <div className="asktool-dialog-selection" role={current.multiSelect ? "group" : "radiogroup"} aria-label={t("askTool.title")}>
          {optionButton(option)}{optionButton(t("askTool.customOption"), true)}
        </div>
        {customInput}
        <div className="asktool-selection-summary"><span role="status">{chosen}</span><span>{t("askTool.selectionHint")}</span>
          <button type="button" className="asktool-decline" disabled={locked} onClick={() => void submit(drafts, request.questions.map(() => null))}>{t("askTool.decline")}</button>
        </div>
        {actions}
      </div>
    </ChoiceDialog>}
  </section>;

  return <section className="asktool-card chat-ui chat-confirm-card" role="region" aria-label={t("askTool.title")}>
    {header}{indicators}
    {request.questions.length > 1 && <div className="asktool-question-number">{t("askTool.questionNumber", { number: index + 1 })}</div>}
    <h3 className="asktool-question">{current.question}</h3>
    <div className="asktool-options" role={current.multiSelect ? "group" : "radiogroup"}>
      {current.options.map(value => <div key={value} className="asktool-choice">{optionButton(value)}</div>)}
      {optionButton(t("askTool.customOption"), true)}
    </div>
    {customInput}{actions}
  </section>;
}
