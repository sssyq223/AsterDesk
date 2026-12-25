import { memo, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ContextCardGroup, PluginSummary } from "@asterdesk/shared";
import {
  IconActivity, IconArrowUpRight, IconBranch, IconCheck, IconChevronDown, IconDiff, IconKey, IconListChecks, IconPlug, IconX,
} from "../../../components/icons";
import { Button, TooltipButton } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { isContextCardPlugin, selectContextCardSession } from "./context-card-session";
import { useContextCards } from "./use-context-cards";
import "./host-context-cards.css";

export const HostContextCards = memo(function HostContextCards() {
  const session = useAppStore(selectContextCardSession);
  const catalog = useAppStore(state => state.plugins);
  const { i18n } = useTranslation();
  if (!session || !catalog.some(plugin => isContextCardPlugin(plugin, session.projectPath))) return null;
  return <SessionCards key={JSON.stringify([session.id, session.projectPath, i18n.language])}
    sessionId={session.id} projectPath={session.projectPath} catalog={catalog} />;
});

function SessionCards({ sessionId, projectPath, catalog }: {
  sessionId: string; projectPath?: string; catalog: readonly PluginSummary[];
}) {
  const { t } = useTranslation();
  const { snapshot, retry, run } = useContextCards(sessionId, projectPath, catalog);
  if (!snapshot || (!snapshot.groups.length && !snapshot.failed)) return null;
  return <section className="host-context-cards" aria-label={t("chat.contextCard.title")} aria-busy={snapshot.busy}>
    {snapshot.failed && <div role="status">
      {t("chat.contextCard.readFailed")}
      <Button type="button" variant="ghost" size="sm" disabled={snapshot.busy} onClick={retry}>{t("common.retry")}</Button>
    </div>}
    {snapshot.groups.map(group => <ContextGroup key={JSON.stringify([group.pluginId, group.id])}
      group={group} busy={snapshot.busy} onAction={itemId => run(group, itemId)} />)}
  </section>;
}

const icons = {
  compact: IconPlug, collaboration: IconBranch, fileChange: IconDiff,
  activity: IconActivity, checklist: IconListChecks, keyValue: IconKey,
};

function ContextGroup({ group, busy, onAction }: {
  group: ContextCardGroup; busy: boolean; onAction: (itemId?: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const inline = group.layout === "inlineList";
  const style = inline ? group.rowStyle ?? "compact" : "compact";
  const Icon = icons[style];
  const rows = inline || showAll ? group.items : group.items.slice(0, group.previewCount);
  return <div className="host-context-group">
    <div className="host-context-heading">
      <Button type="button" variant="ghost" aria-controls={id} aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)} title={group.title + " · " + group.pluginId}>
        <Icon size={14} aria-hidden />
        <bdi>{group.title}</bdi>
        <span>{group.items.length}</span>
        <IconChevronDown size={13} aria-hidden />
      </Button>
      {group.onAction && <TooltipButton type="button" disabled={busy}
        tooltip={t("chat.contextCard.openGroup", { group: group.title })} onClick={() => onAction()}>
        <IconArrowUpRight size={14} aria-hidden />
      </TooltipButton>}
    </div>
    <div id={id} hidden={!expanded}>
      {expanded && <ul aria-label={group.title} data-row-style={style} tabIndex={inline ? 0 : undefined}
        style={inline ? { maxHeight: Math.max(1, group.maxVisibleRows ?? 4) * 34 } : undefined}>
        {rows.map(item => {
          const content = <RowContent item={item} style={style} />;
          return <li key={item.id}>
            {item.onSelect ? <Button className="host-context-row" type="button" variant="ghost" disabled={busy}
              onClick={() => onAction(item.id)}>{content}<IconArrowUpRight size={12} aria-hidden /></Button>
              : <div className="host-context-row">{content}</div>}
          </li>;
        })}
      </ul>}
      {!inline && group.items.length > group.previewCount && <Button variant="ghost" type="button" size="sm"
        aria-expanded={showAll} aria-controls={id} onClick={() => setShowAll(!showAll)}>
        {showAll ? t("chat.contextCard.showLess") : t("chat.contextCard.showAll", { count: group.items.length })}
      </Button>}
    </div>
  </div>;
}

function RowContent({ item, style }: {
  item: ContextCardGroup["items"][number]; style: ContextCardGroup["rowStyle"];
}) {
  const { t } = useTranslation();
  const { status, additions, deletions } = item;
  const label = status === "idle" ? t("sessionCollaboration.statusIdle")
    : status === "waiting_permission" ? t("sessionCollaboration.statusPermission")
      : status && ["running", "completed", "timed_out", "aborted", "stopped", "failed", "denied"].includes(status)
        ? t(`chat.subagentStatus.${status}`) : status;
  return <>
    {style === "checklist" && <span className="host-context-check" aria-hidden>
      {status === "completed" ? <IconCheck size={11} /> : status === "failed" ? <IconX size={11} /> : null}
    </span>}
    <span className="host-context-text">
      <bdi title={item.title}>{item.title}</bdi>
      {item.detail && <small dir="auto" title={item.detail}>{item.detail}</small>}
    </span>
    {style === "fileChange" && (additions !== undefined || deletions !== undefined) && <span className="diff-counts" dir="ltr">
      {additions !== undefined && deletions !== undefined &&
        <span className="sr-only">{t("chat.reviewChangeCounts", { additions, deletions })}</span>}
      {additions !== undefined && <span className="diff-count-add" aria-hidden={deletions !== undefined}>+{additions}</span>}
      {deletions !== undefined && <span className="diff-count-del" aria-hidden={additions !== undefined}>−{deletions}</span>}
    </span>}
    {(style === "keyValue" || style === "activity") && item.value !== undefined && <bdi title={item.value}>{item.value}</bdi>}
    {label && <span className="host-context-status" title={label}>{label}</span>}
  </>;
}
