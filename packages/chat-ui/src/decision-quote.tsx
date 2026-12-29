import { useId, useLayoutEffect, useRef, useState } from "react";
import { normalizeChoiceDetails, type AskToolQuestion } from "@asterdesk/shared";
import { decisionLabel } from "./question-card.js";
import type { Translate } from "./transcript.js";

export type DecisionQuoteStatus = "answered" | "unanswered" | "interrupted";

export type DecisionQuoteProps = {
  request: { requestId: string; questions: AskToolQuestion[] };
  answers: Array<string[] | null> | null;
  status: DecisionQuoteStatus;
  t: Translate;
};

type RecordedQuestion = {
  question: AskToolQuestion;
  answers: string[] | null;
  status: DecisionQuoteStatus;
};

/** One bubble per original question; a skipped or unconfirmed answer stays visible as muted text. */
function recordedQuestions(
  request: DecisionQuoteProps["request"],
  answers: DecisionQuoteProps["answers"],
  status: DecisionQuoteStatus,
): RecordedQuestion[] {
  return request.questions.map((question, index) => {
    const recorded = status === "interrupted" || answers === null ? null : answers[index] ?? null;
    return {
      question,
      answers: recorded?.length ? recorded : null,
      status: recorded?.length ? "answered" : status === "interrupted" ? "interrupted" : "unanswered",
    };
  });
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12l4.5 4.5L19 7" />
    </svg>
  );
}

/** Native top-layer dialog: full original question, every option and the recorded selection. */
function QuoteDialog({ item, onClose, t }: { item: RecordedQuestion; onClose(): void; t: Translate }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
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
  const { question, answers, status } = item;
  const details = normalizeChoiceDetails(question.optionDetails, question.options);
  const chosen = answers ?? [];
  const custom = chosen.filter(value => !question.options.includes(value));
  return (
    <dialog
      ref={ref}
      className="asktool-dialog asktool-quote-dialog chat-ui"
      aria-modal="true"
      aria-labelledby={titleId}
      data-status={status}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
      onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={event => event.stopPropagation()}
    >
      <div className="asktool-dialog-heading">
        <h2 id={titleId}>{question.question}</h2>
        <button type="button" className="asktool-dialog-close" aria-label={t("askTool.closeChoices")} onClick={onClose}>×</button>
      </div>
      <div className="asktool-quote-dialog-body">
        <div className="asktool-quote-dialog-status">
          <span className={`asktool-quote-state${status === "answered" ? " is-answered" : ""}`}>{decisionLabel(status, t)}</span>
          <span>{t("askTool.decisionReadOnly")}</span>
        </div>
        <ul className="asktool-quote-options">
          {question.options.map(option => {
            const isChosen = chosen.includes(option);
            const detail = isChosen ? details?.find(entry => entry.option === option) : undefined;
            return (
              <li key={option} className={`asktool-quote-option${isChosen ? " is-chosen" : ""}`}>
                <span className="asktool-quote-mark" aria-hidden="true">{isChosen ? <CheckIcon /> : null}</span>
                <div className="asktool-quote-option-copy">
                  <span className="asktool-quote-option-label">{option}</span>
                  {detail?.description ? <p className="asktool-quote-option-desc">{detail.description}</p> : null}
                  {detail?.facts?.length ? (
                    <dl className="asktool-quote-option-facts">
                      {detail.facts.map((fact, index) => (
                        <div key={index}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>
                      ))}
                    </dl>
                  ) : null}
                  {detail?.sourceUrl ? (
                    <a href={detail.sourceUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                      {t("askTool.viewSource")} <span aria-hidden="true">↗</span>
                    </a>
                  ) : null}
                </div>
              </li>
            );
          })}
          {custom.map((value, index) => (
            <li key={`custom-${index}`} className="asktool-quote-option is-chosen is-custom">
              <span className="asktool-quote-mark" aria-hidden="true"><CheckIcon /></span>
              <div className="asktool-quote-option-copy">
                <span className="asktool-quote-option-label">{value}</span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </dialog>
  );
}

/**
 * Read-only user-side record of a terminal asktool question. The bubble mirrors the
 * transcript's user bubble colours; opening it shows the full original question.
 */
export function DecisionQuote({ request, answers, status, t }: DecisionQuoteProps) {
  const items = recordedQuestions(request, answers, status);
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const active = openIndex === null ? undefined : items[openIndex];
  if (items.length === 0) return null;
  return (
    <div className="asktool-quote-group chat-ui">
      {items.map((item, index) => (
        <button
          key={`${request.requestId}:${index}`}
          type="button"
          className="asktool-quote-bubble"
          data-status={item.status}
          aria-haspopup="dialog"
          onClick={() => setOpenIndex(index)}
        >
          <span className="asktool-quote-question">{item.question.question}</span>
          <span className="asktool-quote-answer">
            {item.answers
              ? item.answers.map((value, answerIndex) => <span key={answerIndex} className="asktool-quote-value">{value}</span>)
              : decisionLabel(item.status, t)}
          </span>
          <svg className="asktool-quote-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M9 5l7 7-7 7" />
          </svg>
        </button>
      ))}
      {active && openIndex !== null
        ? <QuoteDialog key={`${request.requestId}:${openIndex}`} item={active} onClose={() => setOpenIndex(null)} t={t} />
        : null}
    </div>
  );
}
