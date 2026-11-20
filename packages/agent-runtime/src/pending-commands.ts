/** Runtime-scoped handles for foreground commands whose wait was yielded. */
export interface CommandResult {
  ok: boolean;
  content: unknown;
  isError?: boolean;
  errorCode?: string;
  denied?: boolean;
}

interface Command {
  id: string;
  completion: Promise<void>;
  result?: CommandResult;
  error?: unknown;
  failed: boolean;
  settled: boolean;
  cancel: () => Promise<unknown>;
  cancellation?: Promise<void>;
  removeAbort: () => void;
  waiters: Set<() => void>;
  commandText?: string;
  outcomeClaimed?: boolean;
}

export class PendingCommands {
  private commands = new Map<string, Command>();

  async start(
    id: string,
    execute: () => Promise<CommandResult>,
    cancel: () => Promise<unknown>,
    signal: AbortSignal | undefined,
    wake: AbortSignal,
    onCancel: () => void,
    commandText?: string,
  ): Promise<CommandResult> {
    if (signal?.aborted) throw new Error("Command aborted before launch");
    if (this.commands.size >= 32) {
      for (const [key, entry] of this.commands) {
        if (entry.settled) this.commands.delete(key);
        if (this.commands.size < 32) break;
      }
    }
    if (this.commands.size >= 32) throw new Error("Too many unfinished Bash tasks; stop or wait for existing tasks first");
    const command: Command = {
      id, completion: Promise.resolve(), failed: false, settled: false,
      cancel, commandText, removeAbort: () => signal?.removeEventListener("abort", abort), waiters: new Set(),
    };
    const abort = () => { onCancel(); void this.cancel(command); };
    signal?.addEventListener("abort", abort, { once: true });
    this.commands.set(id, command);
    command.completion = Promise.resolve().then(() => {
      if (signal?.aborted || command.cancellation) throw new Error("Command aborted before launch");
      return execute();
    }).then(
      result => { command.result = result; },
      error => { command.failed = true; command.error = error; },
    ).then(() => {
      command.settled = true;
      command.removeAbort();
      for (const finish of command.waiters) finish();
    });
    // A user message releases only the waiter. The host command keeps its
    // original timeout, process-tree ownership and permission context.
    await this.wait(command, wake);
    if (signal?.aborted) await command.completion;
    const result = await this.result(command, "user_message");
    if (command.settled) this.commands.delete(id);
    else command.removeAbort();
    return result;
  }

  async inspect(id: string, action: "wait" | "status" | "stop", wake: AbortSignal): Promise<CommandResult> {
    const command = this.commands.get(id);
    if (!command) throw new Error("Bash task not found in this runtime; do not rerun the command automatically");
    if (action === "stop") void this.cancel(command);
    if (action !== "status") await this.wait(command, wake, action === "stop" ? 3000 : 10000);
    return this.result(command, wake.aborted ? "user_message" : action === "stop" ? "stop_requested" : "still_running");
  }

  private cancel(command: Command): Promise<void> {
    if (command.settled) return Promise.resolve();
    if (command.cancellation) return command.cancellation;
    let cancellation: Promise<unknown>;
    try { cancellation = command.cancel(); }
    catch (error) { cancellation = Promise.reject(error); }
    return command.cancellation = cancellation.then(
      () => undefined,
      error => {
        command.failed = true;
        command.error = error;
        for (const finish of command.waiters) finish();
      },
    );
  }

  abortAll(): void {
    for (const command of this.commands.values()) void this.cancel(command);
  }

  /** Attribute a late outcome to its command once, not to every polling call. */
  takeOutcomeCommand(id: string): string | undefined {
    const command = this.commands.get(id);
    if (!command?.settled || command.outcomeClaimed) return undefined;
    command.outcomeClaimed = true;
    return command.commandText;
  }

  async settle(): Promise<void> {
    await Promise.all([...this.commands.values()].map(command => command.completion));
  }

  private async result(command: Command, reason: string): Promise<CommandResult> {
    if (command.settled && command.cancellation) await command.cancellation;
    if (command.failed) throw command.error;
    if (command.settled) return command.result!;
    return {
      ok: true,
      content: {
        taskId: command.id, status: command.cancellation ? "stopping" : "running", reason,
        message: "The Bash command is still running and keeps running while you answer. Answer the user's message first: they may be redirecting the work, so judge whether this command should continue, be stopped, or be collected. Do not rerun it. Use Bash with action wait/status/stop and this taskId only after that. A yielded wait does not mean success. The original execution timeout still applies; tasks end on explicit stop or runtime shutdown.",
      },
    };
  }

  private wait(command: Command, wake: AbortSignal, timeoutMs?: number): Promise<void> {
    if (command.settled || wake.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        wake.removeEventListener("abort", finish);
        command.waiters.delete(finish);
        resolve();
      };
      wake.addEventListener("abort", finish, { once: true });
      command.waiters.add(finish);
      if (timeoutMs !== undefined) timer = setTimeout(finish, timeoutMs);
    });
  }
}
