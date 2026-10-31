import { useMemo, useState } from "react";
import { questionAnswerValues, normalizeChoiceDetails, type AskToolQuestion } from "@asterdesk/shared";
import { Button } from "./button.js";
import { SharedChatView } from "./shared-chat-view.js";
import type { Translate } from "./transcript.js";
function ChoiceImage({ url, label, t }: { url: string; label: string; t: Translate }) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  return <div className="asktool-choice-image">{failed ? <span>{t("askTool.imageUnavailable", { defaultValue: "图片暂不可用" })}</span>
    : loaded ? <img src={url} alt={label} referrerPolicy="no-referrer" loading="lazy" onError={() => setFailed(true)} />
    : <button type="button" onClick={() => setLoaded(true)}>{t("askTool.loadImage", { defaultValue: "加载图片" })}</button>}</div>;
}

type DraftAnswer = {
  values: string[];
  customSelected: boolean;
  customText: string;
  skipped: boolean;
};

const CUSTOM_OPTION = "__asktool_custom__";

function emptyDrafts(questions: AskToolQuestion[]): DraftAnswer[] {
  return questions.map(() => ({
    values: [],
    customSelected: false,
    customText: "",
    skipped: false,
  }));
}

export function QuestionCard({ request, queued = 0, t, onSubmit, onError, disabled = false }: {
  request: { requestId: string; questions: AskToolQuestion[] }; queued?: number; t: Translate;
  onSubmit(answers: Array<string[] | null>): Promise<void>; onError(error: unknown): void; disabled?: boolean;
}) {
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState(() => emptyDrafts(request.questions));
  const [resolving, setResolving] = useState(false);
  const current = request.questions[index];
  const currentDraft = drafts[index];

  const currentValues = (draft: DraftAnswer): string[] =>
    questionAnswerValues(draft.values, draft.customText, draft.customSelected);

  const statuses = useMemo(
    () =>
      drafts.map((draft) => {
        if (draft.skipped) return "skipped" as const;
        return currentValues(draft).length > 0 ? "answered" as const : "unanswered" as const;
      }),
    [drafts],
  );

  const updateDraft = (update: (draft: DraftAnswer) => DraftAnswer) => {
    setDrafts((previous) =>
      previous.map((draft, draftIndex) => (draftIndex === index ? update(draft) : draft)),
    );
  };

  const selectOption = (option: string) => {
    updateDraft((draft) => {
      if (option === CUSTOM_OPTION) {
        return {
          ...draft,
          customSelected: !draft.customSelected,
          skipped: false,
          ...(current.multiSelect ? {} : { values: [] }),
        };
      }
      if (current.multiSelect) {
        return {
          ...draft,
          values: draft.values.includes(option)
            ? draft.values.filter((value) => value !== option)
            : [...draft.values, option],
          skipped: false,
        };
      }
      return { ...draft, values: [option], customSelected: false, customText: "", skipped: false };
    });
  };

  const answers = (nextDrafts = drafts): Array<string[] | null> =>
    nextDrafts.map((draft) => {
      const values = currentValues(draft);
      return values.length > 0 && !draft.skipped ? values : null;
    });

  const submit = async (
    nextDrafts = drafts,
    explicitAnswers?: Array<string[] | null>,
  ) => {
    if (resolving || disabled) return;
    setResolving(true);
    try {
      await onSubmit(explicitAnswers ?? answers(nextDrafts));
    } catch (error) {
      onError(error);
      setResolving(false);
    }
  };

  const next = () => {
    const nextDrafts = drafts.map((draft, draftIndex) =>
      draftIndex === index && currentValues(draft).length === 0
        ? { ...draft, skipped: true }
        : draft,
    );
    setDrafts(nextDrafts);
    if (index === request.questions.length - 1) void submit(nextDrafts);
    else setIndex((value) => value + 1);
  };

  const skip = () => {
    const nextDrafts = drafts.map((draft, draftIndex) =>
      draftIndex === index ? { ...draft, skipped: true, values: [], customSelected: false } : draft,
    );
    setDrafts(nextDrafts);
    if (index === request.questions.length - 1) void submit(nextDrafts);
    else setIndex((value) => value + 1);
  };

  return (
    <section className="asktool-card chat-ui chat-confirm-card" role="region" aria-label={t("askTool.title")}>
      <div className="asktool-card-header">
        <div>
          <div className="asktool-card-title" role="status" aria-live="polite">
            {t("askTool.title")}
          </div>
          {(request.questions.length > 1 || queued > 0) && <div className="asktool-card-progress">
            {t("askTool.progress", { current: index + 1, total: request.questions.length })}
            {queued > 0 ? <span> · {t("askTool.queued", { count: queued })}</span> : null}
          </div>}
        </div>
        <button
          type="button"
          className="asktool-decline"
          disabled={resolving || disabled}
          onClick={() => void submit(drafts, request.questions.map(() => null))}
        >
          {t("askTool.decline")}
        </button>
      </div>

      {request.questions.length > 1 && <div className="asktool-indicators" aria-label={t("askTool.indicatorLabel")}>
        {statuses.map((status, statusIndex) => (
          <button
            key={`${request.requestId}-${statusIndex}`}
            type="button"
            className={`asktool-indicator ${status} ${statusIndex === index ? "current" : ""}`}
            aria-label={t(`askTool.status.${status}`, { number: statusIndex + 1 })}
            aria-current={statusIndex === index ? "step" : undefined}
            onClick={() => setIndex(statusIndex)}
          />
        ))}
      </div>}

      {request.questions.length > 1 && <div className="asktool-question-number">
        {t("askTool.questionNumber", { number: index + 1 })}
      </div>}
      <h3 className="asktool-question">{current.question}</h3>
      <div className="asktool-options" role={current.multiSelect ? "group" : "radiogroup"}>
        {current.options.map((option) => {
          const detail = normalizeChoiceDetails(current.optionDetails, current.options)?.find(item => item.option === option);
          const selected = currentDraft.values.includes(option);
          return (
            <div key={option} className={`asktool-choice ${detail ? "asktool-choice-rich" : ""}`}><button
              type="button"
              className={`asktool-option chat-choice-button ${selected ? "selected" : ""}`}
              aria-pressed={current.multiSelect ? selected : undefined}
              aria-checked={!current.multiSelect ? selected : undefined}
              role={current.multiSelect ? "checkbox" : "radio"}
              onClick={() => selectOption(option)}
            >
              <SharedChatView kind="choice" label={option} selected={selected} multiple={current.multiSelect} />
            </button>
            {detail && <div className="asktool-choice-content">
              {detail.imageUrl && <ChoiceImage key={detail.imageUrl} url={detail.imageUrl} label={option} t={t} />}
              {detail.description && <p>{detail.description}</p>}
              {detail.facts?.length ? <dl>{detail.facts.map((fact, i) => <div key={i}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl> : null}
              {detail.sourceUrl && <a href={detail.sourceUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("askTool.viewSource", { defaultValue: "查看来源" })}</a>}
            </div>}
            </div>
          );
        })}
        <button
          type="button"
          className={`asktool-option chat-choice-button asktool-custom-option ${currentDraft.customSelected ? "selected" : ""}`}
          aria-pressed={current.multiSelect ? currentDraft.customSelected : undefined}
          aria-checked={!current.multiSelect ? currentDraft.customSelected : undefined}
          role={current.multiSelect ? "checkbox" : "radio"}
          onClick={() => selectOption(CUSTOM_OPTION)}
        >
          <SharedChatView kind="choice" label={t("askTool.customOption")} selected={currentDraft.customSelected} />
        </button>
      </div>
      {currentDraft.customSelected ? (
        <input
          className="asktool-custom-input"
          value={currentDraft.customText}
          placeholder={t("askTool.customPlaceholder")}
          aria-label={t("askTool.customOption")}
          disabled={resolving || disabled}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
              event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
            ) return;
            event.preventDefault();
            event.stopPropagation();
            if (!resolving && !disabled && !event.repeat && currentValues(currentDraft).length > 0) next();
          }}
          onChange={(event) =>
            updateDraft((draft) => ({ ...draft, customText: event.target.value, skipped: false }))
          }
          autoFocus
        />
      ) : null}

      <div className="asktool-card-actions">
        <Button variant="ghost" disabled={resolving || disabled} onClick={skip}>
          {t("askTool.skip")}
        </Button>
        <Button variant="primary" className="chat-action chat-action-primary" disabled={resolving || disabled} onClick={next}>
          {index === request.questions.length - 1 ? t("askTool.submit") : t("askTool.next")}
        </Button>
      </div>
    </section>
  );
}
