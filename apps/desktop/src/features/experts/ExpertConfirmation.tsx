import type { ExpertConfirmationCard } from "@asterdesk/shared";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, TooltipButton } from "../../components/ui";
import { IconStop } from "../../components/icons";
import type { useExpertConfirmation } from "./useExpertConfirmation";

type Props = ReturnType<typeof useExpertConfirmation> & { stopWithDraft?: () => Promise<void> };

export function ExpertConfirmation(props: Props) {
  const { card, error, refresh, stopWithDraft } = props;
  const { t } = useTranslation();
  if (!card && !error) return null;
  const pending = card?.status === "pending";
  return (
    <section className="expert-confirmation panel-card" aria-label={t("chat.expertConfirmation.label")}>
      <div className="expert-confirmation-status">
        {card && <span role="status">{pending ? t("chat.expertConfirmation.pending") : t("chat.expertConfirmation.interrupted")}</span>}
        {pending && stopWithDraft && (
          <TooltipButton type="button" className="stop-btn" tooltip={t("chat.stopGenerating")}
            ariaLabel={t("chat.stopGenerating")} onClick={() => void stopWithDraft()}>
            <IconStop size={11} aria-hidden />
          </TooltipButton>
        )}
      </div>
      {error && <div role="alert">
        {error === "read" ? <>{t("chat.expertConfirmation.readFailed")} <Button type="button" size="sm" onClick={refresh}>{t("common.retry")}</Button></>
          : t("chat.expertConfirmation.writeFailed")}
      </div>}
      {card && <ConfirmationBody key={JSON.stringify([card.sessionId, card.turnId, card.confirmationId, card.status])}
        {...props} card={card} />}
    </section>
  );
}

function ConfirmationBody({ card, busy, error, submit }: Props & { card: ExpertConfirmationCard }) {
  const { t } = useTranslation();
  const [note, setNote] = useState("");
  const errorId = useId();
  const { title, summary, previewFilePath, actions } = card.confirmation;
  const interrupted = card.status === "interrupted";
  const disabled = busy || error === "read";
  const tooLong = new TextEncoder().encode(note).length > 4096;
  const hasNote = note.length > 0;
  return (
    <div className="expert-confirmation-body" aria-busy={busy} data-interrupted={interrupted}>
      <div className="expert-confirmation-copy">
        <strong dir="auto">{title}</strong>
        <p dir="auto">{summary}</p>
        {previewFilePath && <code dir="ltr">{previewFilePath}</code>}
      </div>
      {!interrupted && actions.some(action => action.allowNote) && <>
        <label>
          {t("chat.expertConfirmation.note")}
          <textarea className="field-textarea" rows={2} value={note} disabled={disabled}
            aria-invalid={tooLong} aria-describedby={tooLong ? errorId : undefined}
            onChange={event => setNote(event.target.value)} />
        </label>
        {tooLong && <span id={errorId} role="alert">{t("chat.expertConfirmation.tooLong")}</span>}
        {hasNote && actions.some(action => !action.allowNote) && <small>{t("chat.expertConfirmation.clearNote")}</small>}
      </>}
      <div className="expert-confirmation-actions">
        {actions.map(action => (
          <Button key={action.id} type="button" size="sm" variant={action.variant === "primary" ? "primary" : "secondary"}
            className={action.variant === "danger" ? "is-danger" : undefined}
            disabled={interrupted || disabled || tooLong || (hasNote && !action.allowNote)}
            onClick={() => submit(card, { actionId: action.id, ...(action.allowNote && hasNote ? { note } : {}) })}>
            <bdi>{action.label}</bdi>
          </Button>
        ))}
        {interrupted && <Button type="button" size="sm" disabled={disabled} onClick={() => submit(card)}>
          {t("chat.expertConfirmation.dismiss")}
        </Button>}
        {busy && <span role="status">{t("common.saving")}</span>}
      </div>
    </div>
  );
}
