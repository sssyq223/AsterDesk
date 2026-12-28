import { expertProcesses } from "./runtime/expert-supervisor";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  SessionSidecarPool as RuntimeAgentSidecar,
  type StderrHandler,
} from "@asterdesk/host-runtime";
import { SubagentContinuations } from "./runtime/subagent-continuations";
import { redactValue } from "./logger";

export type {
  LocalToolHandler,
  LocalToolResult,
  ProjectInstructionResolver,
  SidecarNotificationHandler,
  TrustedExtensionSidecarBridge,
  VendorAuthResolver,
} from "@asterdesk/host-runtime";

function resolveSidecarEntry(): string {
  const candidates = [
    join(process.resourcesPath || "", "agent-runtime/sidecar.js"),
    join(__dirname, "../../../agent-runtime/dist/sidecar.js"),
    join(__dirname, "../../../../packages/agent-runtime/dist/sidecar.js"),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return join(__dirname, "../../../../packages/agent-runtime/dist/sidecar.js");
}

function fallbackStderrLogger(text: string): void {
  console.error(
    `[agent/runtime] ${JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      channel: "agent",
      category: "runtime",
      event: "child.process.stderr",
      message: "child process stderr",
      data: { output: redactValue(text.trimEnd()) },
    })}`,
  );
}

/**
 * The desktop's agent sidecar: the shared stdio transport from
 * `@asterdesk/host-runtime`, launched the only way Electron can run Node
 * code out of process — its own executable with `ELECTRON_RUN_AS_NODE` — on
 * the sidecar bundle this build ships.
 */
export class AgentSidecar extends RuntimeAgentSidecar {
  readonly continuations = new SubagentContinuations();

  override call<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (method === "agent.disposeSession" || method === "agent.executeApprovedPlan") {
      const sessionId = (params as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sessionId === "string") {
        this.continuations.cancel(sessionId);
        if (method === "agent.disposeSession") void expertProcesses.release(sessionId);
      }
    }
    return super.call<T>(method, params);
  }

  override dispose(): Promise<void> {
    this.continuations.dispose();
    return super.dispose();
  }

  constructor(onStderr?: StderrHandler) {
    super({
      launch: {
        command: process.execPath,
        args: [resolveSidecarEntry()],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
      onStderr: onStderr ?? fallbackStderrLogger,
      redactDiagnostic: (text) => String(redactValue(text, { maxStringChars: 512 })),
    });
  }
}
