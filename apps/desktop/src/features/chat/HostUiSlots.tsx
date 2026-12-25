import { memo } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { isActiveInProject, type HostUiSlot, type PluginSummary } from "@asterdesk/shared";
import { Badge, Button, Select } from "../../components/ui";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { ComposerLeftSlot } from "./composer/plugins/SuggestionControls";
import "./host-ui-slots.css";

type Outlet = Pick<HostUiSlot, "slot" | "position"> & { disabled?: boolean };
type Control = { key: string; pluginId: string; slot: HostUiSlot };

// All transcript rows share the same catalog. Recompute only on catalog or project changes,
// not for every mounted action bar during streaming updates.
function groupControls(plugins: readonly PluginSummary[], path?: string) {
  const groups = new Map<string, Control[]>();
  const seen = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.uiSlots?.length || plugin.status !== "ready" || !isActiveInProject(plugin, path)) continue;
    for (const slot of plugin.uiSlots) {
      const key = plugin.id + ":" + slot.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const outlet = slot.slot + ":" + slot.position;
      const controls = groups.get(outlet) ?? [];
      controls.push({ key, pluginId: plugin.id, slot });
      groups.set(outlet, controls);
    }
  }
  // Stable ties retain catalog and declaration order.
  for (const controls of groups.values()) controls.sort((a, b) => (a.slot.order ?? 0) - (b.slot.order ?? 0));
  return groups;
}

let catalog: { plugins: readonly PluginSummary[]; path?: string; groups: ReturnType<typeof groupControls> } | undefined;

function controlsFor(plugins: readonly PluginSummary[], path: string | undefined, outlet: string) {
  if (!plugins?.length) return undefined;
  if (catalog?.plugins !== plugins || catalog.path !== path) {
    catalog = { plugins, path, groups: groupControls(plugins, path) };
  }
  return catalog.groups.get(outlet);
}

// A command has no message argument. All copies of the same control share one in-flight guard.
const usePending = create<Set<string>>(() => new Set());

function HostControl({ control, disabled }: { control: Control; disabled?: boolean }) {
  const { i18n } = useTranslation();
  const { key, pluginId, slot } = control;
  const pending = usePending((keys) => keys.has(key));
  const localize = (value: HostUiSlot["title"]) => typeof value === "string"
    ? value : value[(i18n.resolvedLanguage ?? i18n.language) === "zh-CN" ? "zh-CN" : "en"];
  const title = localize(slot.title);
  const run = async (command: string) => {
    if (disabled || usePending.getState().has(key)) return;
    usePending.setState((keys) => new Set(keys).add(key), true);
    try {
      await api.executeCommand(command, { pluginId, slotId: slot.id });
    } catch {
      useAppStore.getState().showToast(
        localize(slot.title) + ": " + i18n.t("plugins.serviceState.failed"),
        { variant: "error" },
      );
    } finally {
      const keys = new Set(usePending.getState());
      keys.delete(key);
      usePending.setState(keys, true);
    }
  };
  const { command, items } = slot;
  if (command) return (
    <Button type="button" variant="ghost" size="sm" title={title} disabled={disabled || pending}
      onClick={() => void run(command)}>{title}</Button>
  );
  if (items) return (
    <Select aria-label={title} title={title} value="" disabled={disabled || pending} onChange={(event) => {
      const item = items[event.currentTarget.selectedIndex - 1];
      if (item) void run(item.command);
    }}>
      <option value="" disabled>{title}</option>
      {items.map((item, index) => (
        <option key={index} value={item.command}>{localize(item.title)}</option>
      ))}
    </Select>
  );
  const label = <span title={title}>{title}</span>;
  return slot.tone ? <Badge tone={slot.tone}>{label}</Badge> : label;
}

export const HostUiSlots = memo(function HostUiSlots({ slot, position, disabled }: Outlet) {
  const controls = useAppStore((state) => controlsFor(state.plugins, state.workspace?.path, slot + ":" + position));
  const items = controls?.map(control => <HostControl key={control.key} control={control} disabled={disabled} />);
  if (slot === "composerControl" && position === "left") {
    return <ComposerLeftSlot disabled={disabled}>{items}</ComposerLeftSlot>;
  }
  return items ? <div className="host-ui-slots" data-slot={slot} data-position={position}>{items}</div> : null;
});
