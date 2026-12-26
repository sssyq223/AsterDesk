import { useTranslation } from "react-i18next";
import { type ComponentProps, useLayoutEffect, useRef, useState } from "react";
import { installNativeTitleTooltips, type NativeTitleTarget } from "./native-title-tooltips";
import { dismissActiveTooltip, PortalTooltip, TOOLTIP_SHOW_DELAY_MS, useTooltip } from "./ui";

function NativeTitleTooltip({ anchor, label, mode, onClose }: NativeTitleTarget & { onClose: () => void }) {
  const tooltip = useTooltip<HTMLElement>(label, false, TOOLTIP_SHOW_DELAY_MS, true, 100);
  useLayoutEffect(() => {
    tooltip.anchorRef.current = anchor;
    if (mode === "pointer") tooltip.onPointerEnter();
    else tooltip.onFocus();
  }, [anchor, mode]);
  if (!tooltip.open || !tooltip.position) return null;
  if (label.length <= 64 && !label.includes("\n")) {
    return <PortalTooltip label={label} position={tooltip.position} />;
  }
  return <TitleDetails onClose={onClose} label={label} position={tooltip.position} />;
}

function TitleDetails({ label, position, onClose }: Pick<ComponentProps<typeof PortalTooltip>, "label" | "position"> & { onClose: () => void }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copyLabel, setCopyLabel] = useState<"chat.copy" | "chat.copied" | "chat.copyFailed">("chat.copy");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(label);
      setCopyLabel("chat.copied");
    } catch {
      setCopyLabel("chat.copyFailed");
    }
  };
  const large = label.length > 500 || label.split("\n", 7).length > 6;
  return (
    <PortalTooltip label={label} position={position} expanded={expanded}
      className={large ? "ui-hover-card is-large" : "ui-hover-card"}>
      <span className="ui-hover-body" tabIndex={0}>{label}</span>
      <span className="ui-hover-actions">
        <button type="button" onClick={copy}>{t(copyLabel)}</button>
        <button type="button" onClick={() => expanded ? onClose() : setExpanded(true)}>
          {t(expanded ? "common.close" : "chat.expandMessage")}
        </button>
      </span>
    </PortalTooltip>
  );
}

/** No trigger wrapper, layout node or guest-document listener. */
export function NativeTitleTooltipHost({ resetKey }: { resetKey?: string }) {
  const [target, setTarget] = useState<(NativeTitleTarget & { key: number }) | null>(null);
  const controller = useRef<ReturnType<typeof installNativeTitleTooltips> | null>(null);
  useLayoutEffect(() => {
    let key = 0;
    controller.current = installNativeTitleTooltips((next) => {
      const nextKey = ++key;
      setTarget((previous) => next ? {
        ...next,
        key: previous?.anchor === next.anchor && previous.mode === next.mode ? previous.key : nextKey,
      } : null);
    });
    return () => {
      controller.current?.dispose();
      controller.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    controller.current?.dismiss();
    dismissActiveTooltip();
  }, [resetKey]);
  return target ? <NativeTitleTooltip onClose={() => controller.current?.dismiss()} key={target.key} anchor={target.anchor} label={target.label} mode={target.mode} /> : null;
}
