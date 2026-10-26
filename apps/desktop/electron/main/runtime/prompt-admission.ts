/** Called while holding the session operation lock, before any turn/message write. */
export function assertPromptAdmission(activeTurnId: string | undefined, replacingHistory: boolean): void {
  if (activeTurnId && !replacingHistory) {
    throw Object.assign(new Error("Session already has an active turn; this input was not accepted"), {
      errorCode: "AGENT_BUSY",
    });
  }
}
