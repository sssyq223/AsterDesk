import { enrollSeries, sameSeriesZone } from "./assistant-series-policies";
import type { UiMessage } from "@asterdesk/shared";
import { reminderCheckIns, type FeedbackPorts } from "./assistant-check-ins";

type Claim = { round?: 1 | 2; revision?: number };

/** Runs on the same serial lane as check-ins. The cache is a wake hint, never authority. */
export function createReminderFollowUps(
  ports: () => FeedbackPorts,
  running: () => boolean,
  delivered: (sessionId: string, message: UiMessage, recovered?: boolean) => void,
  log: (error: Error) => void,
) {
  let wakeAt = 0;
  let owner = "";
  let client: ReturnType<FeedbackPorts["host"]> | undefined;
  const invalidate = () => { wakeAt = 0; };
  async function tick() {
    const p = ports();
    const { sessionId } = p;
    if (!sessionId || !running()) return;
    let connected = false;
    try {
      const host = p.host();
      connected = true;
      if (owner === sessionId && host === client && p.now() < wakeAt) return;
      owner = sessionId;
      client = host;
      const current = () => running() && ports().sessionId === sessionId && p.host() === host;
      const rows = (await p.list(sessionId)).filter(row => row.state === "delivered" && !row.reportTarget);
      wakeAt = Infinity;
      if (!rows.length) return;
      const pending = new Map<string, 1 | 2>();
      const read = () => reminderCheckIns(
        { ...p, list: async () => rows }, { action: "listReminderCheckIns" },
        (id, round) => pending.set(id, round),
      );
      let { entries } = await read();
      const enrollment = await enrollSeries(p, rows, entries, current);
      if (!current()) return;
      wakeAt = Math.min(wakeAt, enrollment.retryAt);
      if (enrollment.changed) {
        pending.clear();
        ({ entries } = await read());
      }
      const sources = new Map(rows.map(row => [row.messageId, row]));
      for (const { messageId, revision, followUp, checked } of entries) {
        if (checked || !followUp || followUp.status === "muted") continue;
        if (!sameSeriesZone(followUp.timeZone)) {
          if (p.now() < followUp.cutoffAt) wakeAt = Math.min(wakeAt, p.now() + 60_000);
          continue;
        }
        const pendingRound = pending.get(messageId);
        const repair = pendingRound === 1 && followUp.status === "active" && followUp.sent === 1 && p.now() < followUp.finalAt
          ? 1 : pendingRound === 2 && followUp.status === "finished" && p.now() < followUp.cutoffAt ? 2 : undefined;
        if (!repair && followUp.status !== "active") continue;
        if (!repair && followUp.nextAt > p.now()) {
          wakeAt = Math.min(wakeAt, followUp.nextAt);
          continue;
        }
        const row = sources.get(messageId);
        if (!row || !current()) { invalidate(); return; }
        // A pending receipt already owns its slot. Never reserve it twice.
        invalidate();
        let round = repair;
        if (!round) {
          const claim = await host.call<Claim>("assistant.claimReminderFollowUp", {
            sessionId, messageId, expectedRevision: revision, now: p.now(),
          });
          p.changed();
          if ((claim.round !== 1 && claim.round !== 2) || claim.revision !== revision + 1 || !current()) continue;
          round = claim.round;
        }
        await p.verify(sessionId);
        const now = p.now();
        if (!current() || !sameSeriesZone(followUp.timeZone) || now >= followUp.cutoffAt || (round === 1 && now >= followUp.finalAt)) continue;
        const message: UiMessage = {
          id: "assistant-followup:" + round + ":" + row.id, role: "assistant", status: "complete",
          createdAt: new Date(now).toISOString(),
          content: "提醒：" + row.text + "\n\n原定时间：" + new Date(row.dueAt).toLocaleString(),
        };
        const receipt = await host.call<{ accepted: boolean; recovered?: boolean; message?: UiMessage | null }>(
          "assistant.appendReminderFollowUp", { sessionId, messageId, expectedRevision: repair ? revision : revision + 1, now, message },
        );
        if (!current()) return;
        if (repair || !receipt.accepted) p.changed();
        if (receipt.accepted) delivered(sessionId, receipt.message ?? message, !!repair || !!receipt.recovered);
      }
    } catch (error) {
      // A missing Host is a distinct cache key. Probe the cheap accessor on
      // each tick so a reconnect bypasses the log backoff immediately.
      if (!connected) {
        if (owner === sessionId && !client && p.now() < wakeAt) return;
        owner = sessionId;
        client = undefined;
      }
      wakeAt = p.now() + 30_000;
      log(error instanceof Error ? error : Error("Assistant follow-up unavailable"));
    }
  }
  return { invalidate, tick };
}
