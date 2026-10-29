import { useLayoutEffect, useRef, useState } from "react";
import { installNativeTitleTooltips, type NativeTitleTarget } from "./native-title-tooltips";
import { dismissActiveTooltip, PortalTooltip, TOOLTIP_SHOW_DELAY_MS, useTooltip } from "./ui";

function NativeTitleTooltip({ anchor, label, mode }: NativeTitleTarget) {
  const tooltip = useTooltip<HTMLElement>(label, false, TOOLTIP_SHOW_DELAY_MS, true, 100);
  useLayoutEffect(() => {
    tooltip.anchorRef.current = anchor;
    if (mode === "pointer") tooltip.onPointerEnter();
    else tooltip.onFocus();
  }, [anchor, mode]);
  return tooltip.open && tooltip.position
    ? <PortalTooltip label={label} position={tooltip.position} />
    : null;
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
  return target ? <NativeTitleTooltip key={target.key} anchor={target.anchor} label={target.label} mode={target.mode} /> : null;
}
