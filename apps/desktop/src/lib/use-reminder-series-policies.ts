import { useEffect, useRef, useState } from "react";
import { isFollowUpSettings, type AssistantFollowUpSettings, type AssistantReminder, type AssistantSeriesPolicyView } from "@asterdesk/shared";
import { api } from "./api";

export function canManageSeries(row: AssistantReminder) {
  return row.state === "scheduled" && !!row.recurrence && !row.reportTarget;
}

type Policy = AssistantSeriesPolicyView;
type Snapshot = { source: readonly AssistantReminder[]; policies: Policy[] };

/** Read only while the popover needs it. A refreshed schedule invalidates even an unchanged draft. */
export function useReminderSeriesPolicies(
  source: readonly AssistantReminder[] | null | undefined,
  onChanged: () => Promise<void>,
) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [draft, setDraft] = useState<Policy>();
  const [saving, setSaving] = useState<string>();
  const [failure, setFailure] = useState<"conflict" | "failed">();
  const [version, setVersion] = useState(0);
  const pending = useRef(false);

  useEffect(() => {
    setDraft(undefined);
    setSnapshot(undefined);
    if (source === undefined) setFailure(undefined);
    if (!source || saving) return;
    let disposed = false;
    void api.listReminderSeriesPolicies().then(({ policies }) => {
      if (!disposed) setSnapshot({ source, policies: Array.isArray(policies) ? policies : [] });
    }).catch(() => {
      if (!disposed) setSnapshot({ source, policies: [] });
    });
    return () => { disposed = true; };
  }, [source, version, saving]);

  function policyFor(row: AssistantReminder) {
    if (saving || !snapshot || snapshot.source !== source || !canManageSeries(row)) return;
    return snapshot.policies.find(policy => policy?.id === row.id && policy.revision === row.revision &&
      Number.isSafeInteger(policy.policyRevision) && policy.policyRevision >= 0 &&
      (policy.settings === undefined || isFollowUpSettings(policy.settings)) &&
      typeof policy.enabled === "boolean" && typeof policy.timeZone === "string" && policy.timeZone.trim());
  }

  function reload() {
    setDraft(undefined);
    setSnapshot(undefined);
    setVersion(value => value + 1);
  }

  async function submit(row: AssistantReminder, policy: Policy, enabled: boolean, settings?: AssistantFollowUpSettings) {
    if (pending.current || policyFor(row) !== policy || (enabled ? policy !== draft : !policy.enabled)) return;
    if (enabled && (policy.settings ? !isFollowUpSettings(settings) : settings || policy.enabled)) return;
    pending.current = true;
    setDraft(undefined);
    setFailure(undefined);
    setSaving(row.id);
    try {
      const { outcome } = await api.setReminderSeriesPolicy({
        action: "setReminderSeriesPolicy", requestId: crypto.randomUUID(), enabled,
        ...(enabled && settings ? { settings } : {}),
        id: policy.id, revision: policy.revision, policyRevision: policy.policyRevision, timeZone: policy.timeZone,
      });
      if (outcome === "conflict") setFailure("conflict");
      else if (outcome !== "applied" && outcome !== "replayed") setFailure("failed");
    } catch {
      setFailure("failed");
    } finally {
      // Even a lost reply may have applied. Read both views, never replay the command.
      await onChanged().catch(() => setFailure("failed"));
      reload();
      pending.current = false;
      setSaving(undefined);
    }
  }

  return {
    policyFor, draft, saving, failure, submit,
    loading: !!source && !saving && snapshot?.source !== source,
    review(policy?: Policy) { setFailure(undefined); setDraft(policy); },
    retry() {
      setFailure(undefined);
      reload();
      void onChanged().catch(() => setFailure("failed"));
    },
  };
}
