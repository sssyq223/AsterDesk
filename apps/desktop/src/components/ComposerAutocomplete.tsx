import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ComposerCommand } from "@asterdesk/shared";
import type { AutocompleteItem, useComposerAutocomplete } from "../hooks/use-composer-autocomplete";
import {
  IconActivity,
  IconArchive,
  IconArrowUp,
  IconBookOpen,
  IconBot,
  IconBranch,
  IconChat,
  IconFileText,
  IconFolder,
  IconListChecks,
  IconNewSession,
  IconPlug,
  IconSidebar,
  IconSlash,
  IconSparkles,
  IconTarget,
  IconUsers,
  IconWrench,
} from "./icons";
import { TeamAvatar } from "./TeamAvatar";
import { AnchoredMenu } from "./settings/AnchoredMenu";

/**
 * Composer autocomplete panel (D123–D125, spec 08 §11.8): full composer
 * width above the input, focus stays in the textarea — rows accept on
 * mousedown so the caret never leaves the draft.
 */

function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: Array<[number, number]>;
}) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(<span key={`t${at}`}>{text.slice(at, start)}</span>);
    parts.push(
      <span key={`h${start}`} className="composer-ac-hl">
        {text.slice(start, end)}
      </span>,
    );
    at = end;
  }
  if (at < text.length) parts.push(<span key={`t${at}`}>{text.slice(at)}</span>);
  return <>{parts}</>;
}

const GROUP_KEYS: Record<ComposerCommand["kind"], string> = {
  template: "chat.slashGroupTemplates",
  builtin: "chat.slashGroupApp",
  plugin: "chat.slashGroupPlugins",
  extension: "chat.slashGroupExtensions",
  skill: "chat.slashGroupSkills",
};

function CommandIcon({ command }: { command: ComposerCommand }) {
  const name = command.name.toLowerCase();
  const label = `${name} ${command.title.toLowerCase()}`;

  if (command.kind === "template") return <IconSlash size={14} />;
  if (command.kind === "skill") return <IconBookOpen size={14} />;
  if (command.kind === "plugin") return <IconPlug size={14} />;
  if (command.kind === "extension") return <IconWrench size={14} />;
  if (command.kind === "builtin") {
    if (name === "new") return <IconNewSession size={14} />;
    if (name === "compact") return <IconArchive size={14} />;
    if (name === "goal") return <IconTarget size={14} />;
    if (name === "plan") return <IconListChecks size={14} />;
  }

  // Application commands use their action rather than a shared command glyph.
  if (/mcp|plugin/.test(label)) return <IconPlug size={14} />;
  if (/usage|context|token|cost/.test(label)) return <IconActivity size={14} />;
  if (/sidebar|panel/.test(label)) return <IconSidebar size={14} />;
  if (/share|export/.test(label)) return <IconArrowUp size={14} />;
  if (/branch|fork/.test(label)) return <IconBranch size={14} />;
  if (/init|initialize|setup/.test(label)) return <IconFileText size={14} />;
  if (/compact|archive/.test(label)) return <IconArchive size={14} />;
  if (/feedback|review|comment/.test(label)) return <IconChat size={14} />;
  if (/quick|fast|speed/.test(label)) return <IconSparkles size={14} />;
  if (/infer|reason|think/.test(label)) return <IconBot size={14} />;
  return <IconSparkles size={14} />;
}

export function ComposerAutocomplete({
  anchorRef,
  positionAnchorRef,
  ac,
  onAccept,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  positionAnchorRef: React.RefObject<HTMLElement | null>;
  ac: ReturnType<typeof useComposerAutocomplete>;
  onAccept: (index: number) => void;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ac.open) return;
    listRef.current
      ?.querySelector(`[data-ac-index="${ac.highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [ac.open, ac.highlight]);

  if (!ac.open) return null;

  const renderRow = (item: AutocompleteItem, index: number) => {
    const active = index === ac.highlight;
    const rowClass = `composer-plus-item composer-ac-item ${active ? "kb-active" : ""}`;
    const commonProps = {
      type: "button" as const,
      role: "option" as const,
      "aria-selected": active,
      "data-ac-index": index,
      className: rowClass,
      // Mousedown keeps focus in the textarea (input-retained overlay).
      onMouseDown: (e: React.MouseEvent) => {
        e.preventDefault();
        onAccept(index);
      },
      onMouseMove: () => ac.setHighlight(index),
    };
    if (item.kind === "mention") {
      return (
        <button key={`m:${item.id}`} {...commonProps}>
          {item.id === "all" ? <IconUsers size={16} aria-hidden /> : <TeamAvatar name={item.name} tone={item.tone} />}
          <span className="composer-ac-name">@<Highlighted text={item.name} ranges={item.match.ranges} /></span>
          {item.role && item.role !== item.name ? <span className="composer-ac-hint">{item.role}</span> : null}
        </button>
      );
    }
    if (item.kind === "command") {
      return (
        <button key={`c:${item.command.kind}:${item.command.name}`} {...commonProps}>
          <span className="composer-ac-icon">
            <CommandIcon command={item.command} />
          </span>
          <span className="composer-ac-name">
            /<Highlighted text={item.command.name} ranges={item.match.ranges} />
          </span>
          {item.command.kind === "skill" && item.command.title !== item.command.name ? (
            <span className="composer-ac-hint">{item.command.title}</span>
          ) : null}
          {item.command.argumentHint ? (
            <span className="composer-ac-hint">{item.command.argumentHint}</span>
          ) : null}
          {item.command.description ? (
            <span className="composer-ac-desc">{item.command.description}</span>
          ) : null}
        </button>
      );
    }
    const isDir = item.entry.kind === "dir";
    const name = item.entry.path.split("/").pop() ?? item.entry.path;
    const displayName = `${name}${isDir ? "/" : ""}`;
    return (
      <button
        key={`p:${item.entry.path}`}
        {...commonProps}
        aria-label={`${displayName} — ${item.entry.path}`}
        title={item.entry.path}
      >
        <span className="composer-ac-icon">
          {isDir ? <IconFolder size={14} /> : <IconFileText size={14} />}
        </span>
        <span className="composer-ac-name">{displayName}</span>
      </button>
    );
  };

  const rows: React.ReactNode[] = [];
  let lastGroup: string | null = null;
  ac.items.forEach((item, index) => {
    if (ac.mentions && item.kind !== "command" && item.kind !== lastGroup) {
      lastGroup = item.kind;
      rows.push(
        <div key={`g:${item.kind}`} className="composer-model-group-label">
          {t(item.kind === "mention" ? "teamConversation.members" : "chat.fileMenu")}
        </div>,
      );
    }
    if (item.kind === "command") {
      const group = item.command.kind;
      if (group !== lastGroup) {
        lastGroup = group;
        rows.push(
          <div key={`g:${group}`} className="composer-model-group-label">
            {t(GROUP_KEYS[group])}
          </div>,
        );
      }
    }
    rows.push(renderRow(item, index));
  });

  const emptyKey = ac.mentions ? "teamConversation.mentionEmpty" :
    ac.mode === "file"
      ? ac.noWorkspace
        ? "chat.fileNoWorkspace"
        : "chat.fileEmpty"
      : "chat.slashEmpty";

  return (
    <AnchoredMenu
      className="composer-autocomplete-anchor"
      open={ac.open}
      onClose={ac.close}
      anchorRef={anchorRef}
      positionAnchorRef={positionAnchorRef}
      menuClassName="composer-autocomplete"
      label={t(ac.mentions ? "teamConversation.mentionMenu" : ac.mode === "file" ? "chat.fileMenu" : "chat.slashMenu")}
      role="listbox"
      side="top"
      matchAnchorWidth
      initialFocus="none"
      restoreFocus={false}
      trigger={() => null}
    >
      <div className="composer-ac-list" ref={listRef}>
        {rows.length > 0 ? (
          rows
        ) : (
          <div className="composer-model-empty">{t(emptyKey)}</div>
        )}
      </div>
      <div className="composer-ac-footer">
        <span>{t("chat.acHint")}</span>
        {ac.truncated ? (
          <span className="composer-ac-truncated">{t("chat.fileTruncated")}</span>
        ) : null}
      </div>
    </AnchoredMenu>
  );
}
