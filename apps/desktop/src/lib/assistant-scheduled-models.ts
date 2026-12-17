import { THINKING_LEVELS, type AppSettings, type ProviderPublic, type SessionSummary, type ThinkingLevel } from "@asterdesk/shared";

export type ProposalModelOption = {
  key: string;
  label: string;
  thinkingLevels: ThinkingLevel[];
  isDefault: boolean;
};

/** Collect ready models authorized for AI delegation (or app default) for task proposals. */
export function collectProposalModels(
  providers: readonly ProviderPublic[] | undefined,
  settings: Partial<AppSettings> | undefined,
): ProposalModelOption[] {
  if (!providers?.length) return [];
  const enabled = providers.filter((p) => p.enabled !== false);
  const isReady = (p: ProviderPublic) =>
    p.hasSecret === true || p.hasOauth === true || p.authKind === "none";
  const defaultProvider =
    enabled.find((p) => p.id === settings?.defaultProviderId) ??
    enabled.find(isReady) ??
    enabled[0];
  const defaultModelId =
    (defaultProvider?.id === settings?.defaultProviderId ? settings?.defaultModelId : undefined) ||
    defaultProvider?.models?.[0]?.id ||
    defaultProvider?.defaultModelId;
  const result: ProposalModelOption[] = [];
  let defaultAssigned = false;
  for (const provider of enabled) {
    if (!isReady(provider)) continue;
    const bindings = provider.models?.length
      ? provider.models
      : provider.defaultModelId
        ? [{ id: provider.defaultModelId, alias: undefined, availableForSubagents: false, thinkingLevels: undefined }]
        : [];
    for (const binding of bindings) {
      const modelId = String(binding.id ?? "").trim();
      if (!modelId) continue;
      const isDefault =
        !defaultAssigned && provider.id === defaultProvider?.id && modelId === defaultModelId;
      if (isDefault) defaultAssigned = true;
      if (!binding.availableForSubagents && !isDefault) continue;
      const rawLevels = binding.thinkingLevels ?? provider.supportedThinkingLevels ?? ["off"];
      const thinkingLevels = rawLevels.filter((lvl): lvl is ThinkingLevel =>
        THINKING_LEVELS.includes(lvl as ThinkingLevel),
      );
      const displayName = binding.alias?.trim() || modelId;
      result.push({
        key: `${provider.id}/${modelId}`,
        label: `${displayName} (${provider.name})`,
        thinkingLevels: thinkingLevels.length ? thinkingLevels : ["off"],
        isDefault,
      });
    }
  }
  return result;
}

export function resolveEffectivePermissionMode(
  session: Pick<SessionSummary, "permissionMode"> | undefined,
  settings: Partial<AppSettings> | undefined,
): "ask" | "accept-edits" | "auto" {
  const mode = session?.permissionMode;
  if (mode === "ask" || mode === "accept-edits" || mode === "auto") return mode;
  const fallback = settings?.defaultPermissionMode;
  if (fallback === "ask" || fallback === "accept-edits" || fallback === "auto") return fallback;
  return "ask";
}

export function toLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseLocalDateTimeInput(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function formatScheduledTimeLabel(ms: number, nowMs = Date.now()): string {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayStart = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const diffDays = Math.round((dayStart(d) - dayStart(now)) / 86_400_000);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `明天 ${hm}`;
  if (diffDays === 2) return `后天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function formatPermissionModeLabel(mode?: string): string {
  if (mode === "auto") return "完全自动 (auto)";
  if (mode === "accept-edits") return "自动允许编辑 (accept-edits)";
  return "每次询问 (ask)";
}

export function formatThinkingLevelLabel(level?: string): string {
  switch (level) {
    case "off": return "关闭 (off)";
    case "minimal": return "极轻 (minimal)";
    case "low": return "轻度 (low)";
    case "medium": return "中等 (medium)";
    case "high": return "深度 (high)";
    case "xhigh": return "极深 (xhigh)";
    default: return "继承助手";
  }
}
