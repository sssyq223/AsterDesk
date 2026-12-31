import type { ProviderPublic } from "@asterdesk/shared";
import { useAppStore } from "../../stores/app-store";

/** Show only the live owner's localized catalog text, never persisted plugin data. */
export function PluginProviderDetails({ provider }: { provider: ProviderPublic }) {
  const entry = useAppStore(({ plugins }) => plugins
    .find(plugin => plugin.id === provider.ownerPluginId && plugin.enabled && plugin.status === "ready")
    ?.providerCatalog?.find(item => item.pluginId === provider.ownerPluginId && item.providerId === provider.id));
  if (!entry) return null;
  return (
    <div className="model-provider-row-meta">
      <span style={{ overflowWrap: "anywhere" }}>
        {entry.category}
        {entry.description ? <> <span aria-hidden>·</span> {entry.description}</> : null}
      </span>
    </div>
  );
}
