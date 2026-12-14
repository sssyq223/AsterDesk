import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@asterdesk/shared";
import { AnchoredMenu } from "./AnchoredMenu";
import { IconCheck, IconChevronDown } from "../icons";
import { APPEARANCE_PRESETS, APPEARANCE_TARGETS, normalizeHex, resolveAppearanceColor, type AppearanceTarget } from "../../lib/appearance-colors";

type Props = { settings: AppSettings; saveSettings: (patch: Partial<AppSettings>) => Promise<void> };
function ColorRow({ target, settings, saveSettings }: Props & { target: AppearanceTarget }) {
  const { t } = useTranslation();
  const stored = settings[target] ?? "default";
  const customStored = stored.startsWith("#");
  const [custom, setCustom] = useState(customStored);
  const [draft, setDraft] = useState(customStored ? stored : "#3A83F7");
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const queued = useRef<string | null>(null);
  const running = useRef(false);
  const saveRef = useRef(saveSettings);
  saveRef.current = saveSettings;
  useEffect(() => {
    if (!running.current) {
      setCustom(stored.startsWith("#"));
      if (stored.startsWith("#")) setDraft(stored);
    }
  }, [stored]);
  // Serialize rapid valid HEX edits: an older request must not win the race.
  const persist = async (value: string) => {
    queued.current = value;
    if (running.current) return;
    running.current = true;
    setSaving(true);
    setError(false);
    try {
      while (queued.current !== null) {
        const next = queued.current;
        queued.current = null;
        await saveRef.current({ [target]: next });
      }
    } catch {
      queued.current = null;
      setError(true);
    } finally {
      running.current = false;
      setSaving(false);
    }
  };
  const selected = custom ? "custom" : stored;
  const choices = ["default", ...Object.keys(APPEARANCE_PRESETS), "custom"];
  const color = resolveAppearanceColor(custom ? draft : stored);
  const defaultColor = target === "userMessageColor" ? "var(--ds-user-message-bg)" : "var(--ds-bg-sidebar)";
  return (
    <div className="settings-row appearance-color-row">
      <div className="settings-row-copy"><div className="settings-row-title">{t(`settings.appearanceColors.${target}`)}</div></div>
      <div className="settings-row-control appearance-color-controls">
        <AnchoredMenu open={open} onClose={close} label={t(`settings.appearanceColors.${target}`)} menuClassName="appearance-color-menu" role="menu"
          onMenuKeyDown={event => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
            if (!items.length) return;
            event.preventDefault();
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
            items[next].focus();
          }}
          trigger={ref => <button ref={ref} type="button" className="settings-theme-trigger appearance-color-trigger" aria-haspopup="menu" aria-expanded={open}
            aria-label={t(`settings.appearanceColors.${target}`)} disabled={saving} onClick={() => setOpen(!open)}>
            {selected !== "custom" && <span className="appearance-color-dot" style={{ backgroundColor: color ?? defaultColor }} />}
            {t(`settings.appearanceColors.${selected}`)}<IconChevronDown size={12} />
          </button>}>
          <div role="menu" aria-label={t(`settings.appearanceColors.${target}`)}>
            {choices.map(choice => <button key={choice} type="button" role="menuitemradio" aria-checked={selected === choice}
              className="appearance-color-option" onClick={() => {
                setOpen(false);
                if (choice === "custom") { const value = normalizeHex(draft) ?? "#3A83F7"; setDraft(value); setCustom(true); void persist(value); }
                else { setCustom(false); void persist(choice); }
              }}>
              {choice !== "custom" && <span className="appearance-color-dot" style={{ backgroundColor: resolveAppearanceColor(choice) ?? defaultColor }} />}
              <span>{t(`settings.appearanceColors.${choice}`)}</span>{selected === choice && <IconCheck size={14} />}
            </button>)}
          </div>
        </AnchoredMenu>
        {custom && <label className="appearance-color-hex">
          <span className="appearance-color-dot" style={{ backgroundColor: color ?? resolveAppearanceColor(stored) ?? "#3A83F7" }} />
          <input type="text" value={draft} maxLength={7} spellCheck={false} autoComplete="off" placeholder="#3A83F7"
            aria-label={t("settings.appearanceColors.hex")} aria-invalid={!normalizeHex(draft)} onChange={event => {
              const next = event.target.value; setDraft(next);
              const valid = normalizeHex(next); if (valid) void persist(valid);
            }} />
        </label>}
        {(error || (custom && !normalizeHex(draft))) && <span className="appearance-color-error" role="status">
          {t(error ? "settings.appearanceColors.saveError" : "settings.appearanceColors.invalid")}
        </span>}
      </div>
    </div>
  );
}
export function AppearanceColorRows(props: Props) {
  const queue = useRef(Promise.resolve());
  const saveRef = useRef(props.saveSettings);
  saveRef.current = props.saveSettings;
  const save = (patch: Partial<AppSettings>) => {
    const pending = queue.current.then(() => saveRef.current(patch));
    queue.current = pending.catch(() => {});
    return pending;
  };
  return <>{APPEARANCE_TARGETS.map(target => <ColorRow key={target} target={target} settings={props.settings} saveSettings={save} />)}</>;
}
