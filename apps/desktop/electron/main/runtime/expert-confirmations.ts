import type { ExpertConfirmationCard, ExpertConfirmationReply, ExpertConfirmationSpec, SessionExpertBinding } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";

type Host = Pick<HostProcess, "call">;
type Request = {
  sessionId: string; turnId: string; binding: SessionExpertBinding; checkId: string;
  candidateDigest: string; confirmation: ExpertConfirmationSpec;
};
type Pending = {
  host: Host; request: Request; card?: ExpertConfirmationCard; resolving: boolean;
  resolve: (reply: ExpertConfirmationReply) => void; reject: (error: Error) => void;
};
function local(id: string) {
  if (typeof id !== "string" || !id.trim() || id.startsWith("native-pi:") || id.startsWith("remote:")) {
    throw new Error("Local expert session required");
  }
}

/** SQLite owns the card. Only this process can settle the associated live invocation. */
export class ExpertConfirmations {
  private readonly pending = new Map<string, Pending>();
  onChange?: (payload: { sessionId: string; card: ExpertConfirmationCard | null }) => void;

  private publish(sessionId: string, card: ExpertConfirmationCard | null) {
    try { this.onChange?.({ sessionId, card }); }
    catch { console.warn("Expert confirmation notification unavailable"); }
  }

  assertSteerable(sessionId: string, turnId: string) {
    if (this.pending.get(sessionId)?.request.turnId === turnId) {
      throw Object.assign(new Error("EXPERT_CONFIRMATION_PENDING"), { errorCode: "EXPERT_CONFIRMATION_PENDING" });
    }
  }

  request(host: Host, request: Request, authorize: () => Promise<void>) {
    const { sessionId } = request;
    local(sessionId);
    if (this.pending.has(sessionId)) throw new Error("EXPERT_CONFIRMATION_PENDING");
    return new Promise<ExpertConfirmationReply>((resolve, reject) => {
      const item: Pending = { host, request, resolve, reject, resolving: false };
      // Reserve before the first await, including authorization and database I/O.
      this.pending.set(sessionId, item);
      void this.create(item, authorize).catch(() => {
        if (this.pending.get(sessionId) === item) this.cancel(sessionId, request.turnId);
      });
    });
  }

  private async create(item: Pending, authorize: () => Promise<void>) {
    const { sessionId, turnId } = item.request;
    await authorize();
    if (this.pending.get(sessionId) !== item) return;
    const { card } = await item.host.call<{ card: ExpertConfirmationCard }>("experts.confirmations.create", item.request);
    if (this.pending.get(sessionId) !== item) {
      await this.interrupt(item);
      return;
    }
    if (card?.status !== "pending" || card.sessionId !== sessionId || card.turnId !== turnId ||
        card.checkId !== item.request.checkId || !card.confirmationId) throw new Error("Invalid expert card");
    item.card = card;
    this.publish(sessionId, card);
  }

  async get(host: Host, sessionId: string) {
    local(sessionId);
    const item = this.pending.get(sessionId);
    const result = await host.call<{ card: ExpertConfirmationCard | null }>("experts.confirmations.get", { sessionId });
    // Reading can revoke a card in Rust. Settle its live wait without interrupting
    // any later request. A null read can race a successful resolve in progress.
    if (item?.card && item.host === host && this.pending.get(sessionId) === item &&
        result.card?.status === "interrupted" && result.card.turnId === item.request.turnId &&
        result.card.confirmationId === item.card.confirmationId) {
      this.rejectWait(item, result.card);
    }
    return result;
  }

  async resolve(host: Host, { sessionId, confirmationId, actionId, note }: ExpertConfirmationReply & { sessionId: string }) {
    local(sessionId);
    const item = this.pending.get(sessionId);
    if (!item?.card || item.host !== host || item.card.confirmationId !== confirmationId || item.resolving) {
      throw new Error("Expert confirmation unavailable");
    }
    item.resolving = true;
    try {
      const { reply } = await host.call<{ reply: ExpertConfirmationReply }>("experts.confirmations.resolve", {
        sessionId, confirmationId, actionId, ...(note !== undefined ? { note } : {}),
      });
      if (this.pending.get(sessionId) !== item) throw new Error("Expert confirmation expired");
      if (reply?.confirmationId !== confirmationId || reply.actionId !== actionId) {
        this.cancel(sessionId, item.request.turnId);
        throw new Error("Invalid expert reply");
      }
      this.pending.delete(sessionId);
      item.resolve(reply);
      this.publish(sessionId, null);
      return { ok: true };
    } catch (error) {
      // A lost response must never turn into an implicit acceptance or a stuck turn.
      if (this.pending.get(sessionId) === item) {
        const current = await this.get(host, sessionId).catch(() => null);
        if (this.pending.get(sessionId) === item && (current?.card?.status !== "pending" ||
            current.card.confirmationId !== confirmationId)) this.cancel(sessionId, item.request.turnId);
      }
      throw error;
    } finally { item.resolving = false; }
  }

  async dismiss(host: Host, sessionId: string, confirmationId: string) {
    local(sessionId);
    const result = await host.call<{ ok: true }>("experts.confirmations.dismiss", { sessionId, confirmationId });
    if (!this.pending.has(sessionId)) this.publish(sessionId, null);
    return result;
  }

  cancel(sessionId: string, turnId: string) {
    const item = this.pending.get(sessionId);
    if (!item || item.request.turnId !== turnId) return;
    this.rejectWait(item, item.card ? { ...item.card, status: "interrupted" } : null);
    void this.interrupt(item);
  }

  private rejectWait(item: Pending, card: ExpertConfirmationCard | null) {
    const { sessionId } = item.request;
    this.pending.delete(sessionId);
    item.reject(new Error("Expert confirmation cancelled"));
    this.publish(sessionId, card);
  }

  private async interrupt(item: Pending) {
    const { sessionId, turnId } = item.request;
    try {
      await item.host.call("experts.confirmations.interrupt", { sessionId, turnId });
      const { card } = await this.get(item.host, sessionId);
      if (!this.pending.has(sessionId) && card?.turnId === turnId && card.status === "interrupted") {
        this.publish(sessionId, card);
      }
    } catch { console.warn("Expert confirmation interruption unavailable"); }
  }
}
