export type PendingTeamMessage = {
  text: string;
  idempotencyKey: string;
  accepted: boolean;
};

export type LatestRequestGate = ReturnType<typeof createLatestRequestGate>;

export function createLatestRequestGate() {
  let current = 0;
  return {
    begin: () => ++current,
    invalidate: () => { current += 1; },
    isCurrent: (requestId: number) => current === requestId,
  };
}

export async function loadLatestTeam<T>(
  gate: LatestRequestGate,
  load: () => Promise<T>,
  onSuccess: (result: T) => void,
  onFailure: () => void,
): Promise<T> {
  const requestId = gate.begin();
  try {
    const result = await load();
    if (gate.isCurrent(requestId)) onSuccess(result);
    return result;
  } catch (error) {
    if (gate.isCurrent(requestId)) onFailure();
    throw error;
  }
}

export async function dispatchTeamMessage(
  teamId: string,
  pending: PendingTeamMessage,
  appendMessage: (input: { teamId: string; text: string; idempotencyKey: string }) => Promise<unknown>,
  reloadTeam: () => Promise<unknown>,
  sendPrompt: (text: string, sessionId: string) => Promise<boolean>,
): Promise<void> {
  await appendMessage({ teamId, text: pending.text, idempotencyKey: pending.idempotencyKey });
  await reloadTeam();
  if (pending.accepted) return;
  const accepted = await sendPrompt(pending.text, teamId);
  if (!accepted) throw new Error("team prompt was not accepted");
  pending.accepted = true;
}
