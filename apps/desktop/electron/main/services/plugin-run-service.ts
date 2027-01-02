import type { RuntimeProviderConfig } from "@asterdesk/agent-runtime";
import type { PluginRunEvent, PluginRunInput, PluginRunResult } from "@asterdesk/plugin-sdk";
import { OAUTH_AUTH_KIND, type AppSettings, type ThinkingLevel } from "@asterdesk/shared";
import { createPluginRunTransport, type PluginRunTransport, type PluginRunTransportOptions } from "../plugin-run-transport";
import type { PluginRunExecutionContext } from "../plugin-runs";

export type PluginRunContext = PluginRunExecutionContext;

type RunHost = {
  isAvailable: () => boolean;
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>;
};
type RunLaunch = {
  providerId: string;
  modelId: string;
  sidecarParams: { provider: RuntimeProviderConfig; thinkingLevel: ThinkingLevel };
};
export type PluginRunServiceDependencies = {
  getHost: () => RunHost | null;
  resolveAgentRuntimeLaunch: (
    sessionId: string,
    session: Record<string, never>,
    settings: AppSettings,
    overrides: { mode: "agent"; providerId: string; modelId: string; thinkingLevel: ThinkingLevel },
  ) => Promise<RunLaunch>;
  vendorOAuth?: { resolveAuth: (providerId: string) => ReturnType<NonNullable<RuntimeProviderConfig["resolveAuth"]>> };
  createTransport?: (options: PluginRunTransportOptions) => PluginRunTransport;
};

type Lease = { leaseId: string; tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }> };
const nativeTools = new Set(["Read", "Glob", "Grep", "Write", "Edit"]);
const thinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const stopReasons = new Set(["completed", "max_turns", "max_tokens", "timeout", "denied", "failed", "cancelled"]);
const safeCodes = new Set([
  "INVALID_ARGUMENT", "PERMISSION_DENIED", "HOST_UNAVAILABLE", "UNSUPPORTED", "AUTH_FAILED", "MODEL_UNAVAILABLE", "RUN_FAILED", "RUN_PROTOCOL_ERROR", "RUN_PROCESS_FAILED", "TIMEOUT", "CANCELLED", "INTERNAL", "TOOL_FAILED", "PROVIDER_ERROR", "CONTEXT_LENGTH_EXCEEDED",
  "RUN_CANCELLED", "EVENT_CALLBACK_FAILED", "CONTEXT_LIMIT", "OUTPUT_LIMIT", "MODEL_CANCELLED", "MODEL_FAILED", "MODEL_INCOMPLETE", "TOOL_CALL_LIMIT", "TOOL_NOT_GRANTED", "TOOL_ARGUMENT_LIMIT", "TOOL_ARGUMENT_INVALID", "TOOL_DENIED", "TOOL_OUTPUT_LIMIT", "INVALID_SETUP",
]);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function failure(code: string): Error & { code: string } {
  return Object.assign(new Error("Plugin run failed."), { code });
}
function safeCode(error: unknown): string {
  const code = record(error) ? [error.errorCode, record(error.data) ? error.data.errorCode : undefined, error.code].find(value => typeof value === "string") : undefined;
  if (code === "PLUGIN_AGENT_DENIED") return "PERMISSION_DENIED";
  if (code === "INVALID_PARAMS") return "INVALID_ARGUMENT";
  return typeof code === "string" && safeCodes.has(code) ? code : "RUN_FAILED";
}

/** Main owns provider credentials and the captured host lease; the child owns only one agent loop. */
export function createPluginRunService(dependencies: PluginRunServiceDependencies) {
  return {
    run(input: PluginRunInput, context: PluginRunContext): Promise<PluginRunResult> {
      const host = dependencies.getHost();
      return new Promise((resolve) => {
        let stopped = false;
        let leaseId: string | undefined;
        let release: Promise<boolean> | undefined;
        let transport: PluginRunTransport | undefined;
        let unsubscribe: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let checking = false;
        let pending = 0;
        let queue = Promise.resolve();
        let text = "";
        let textTail = "";
        let turns = 0;
        let toolCalls = 0;
        const requests = new Set<string>();
        const activeExecutions = new Set<Promise<unknown>>();
        const messageIds = new Set<string>();
        const secrets = new Set<string>();
        const redact = (value: string) => {
          for (const secret of secrets) value = value.split(secret).join("[redacted]");
          return value;
        };
        const redactDelta = (value: string) => {
          const sanitized = redact(textTail + value);
          let retained = 0;
          for (const secret of secrets) {
            for (let size = Math.min(secret.length - 1, sanitized.length); size > retained; size -= 1) {
              if (secret.startsWith(sanitized.slice(-size))) { retained = size; break; }
            }
          }
          textTail = retained ? sanitized.slice(-retained) : "";
          return retained ? sanitized.slice(0, -retained) : sanitized;
        };
        const rememberAuth = (value: unknown) => {
          if (!record(value)) return;
          if (typeof value.apiKey === "string" && value.apiKey) secrets.add(value.apiKey);
          if (record(value.headers)) {
            for (const item of Object.values(value.headers)) if (typeof item === "string" && item) secrets.add(item);
          }
        };
        const assertBound = () => {
          if (dependencies.getHost() !== host || !host?.isAvailable()) throw failure("HOST_UNAVAILABLE");
          context.assertCurrent();
        };
        const guard = () => {
          assertBound();
          if (stopped || context.signal.aborted) throw failure("CANCELLED");
        };
        const wait = async <T>(operation: () => Promise<T>): Promise<T> => {
          guard();
          try {
            const result = await operation();
            guard();
            return result;
          } catch (error) {
            guard();
            throw error;
          }
        };
        // Revocation intentionally targets the original host even after replacement or cancellation.
        const releaseLease = (): Promise<boolean> => {
          if (release) return release;
          if (!leaseId || !host) return Promise.resolve(true);
          release = new Promise<boolean>((done) => {
            const timeout = setTimeout(() => done(false), 2000);
            try {
              void host.call("pluginAgent.end", { leaseId }).then(() => {
                clearTimeout(timeout);
                done(true);
              }, () => {
                clearTimeout(timeout);
                done(false);
              });
            } catch {
              clearTimeout(timeout);
              done(false);
            }
          });
          return release;
        };
        const failedResult = (code: string, stage: "setup" | "model" | "finalize" = "setup"): PluginRunResult => ({
          runId: context.runId,
          text: redact(text + textTail),
          stopReason: code === "CANCELLED" ? "cancelled" : code === "TIMEOUT" ? "timeout" : code === "PERMISSION_DENIED" ? "denied" : "failed",
          turns,
          toolCalls,
          usage: { inputTokens: 0, outputTokens: 0, incomplete: true },
          error: { code, stage, retryable: false },
          ...(messageIds.size ? { pendingMessageCount: messageIds.size, undeliveredMessageIds: [...messageIds] } : {}),
        });
        const finish = (result: PluginRunResult) => {
          if (stopped) return;
          stopped = true;
          if (timer) clearTimeout(timer);
          if (heartbeat) clearInterval(heartbeat);
          context.signal.removeEventListener("abort", abort);
          try { unsubscribe?.(); } catch { result = failedResult("RUN_FAILED", "finalize"); }
          let childClosed: Promise<boolean>;
          try { childClosed = Promise.resolve(transport?.close()).then(() => true, () => false); }
          catch { childClosed = Promise.resolve(false); }
          const executionsSettled = Promise.allSettled([...activeExecutions]);
          // End cancels native work; do not release the gateway slot until both owners drain.
          void Promise.all([releaseLease(), childClosed, executionsSettled]).then(([released, childExited]) => {
            if (!released || !childExited) {
              result = { ...result, stopReason: result.stopReason === "completed" || result.stopReason === "max_turns" || result.stopReason === "max_tokens" ? "failed" : result.stopReason, error: { code: childExited ? "RUN_FAILED" : "RUN_PROCESS_FAILED", stage: "finalize", retryable: false } };
            }
            if (!context.signal.aborted) {
              try { assertBound(); } catch (error) { result = failedResult(safeCode(error), "finalize"); }
            }
            resolve(result);
          });
        };
        const fail = (error: unknown) => finish(failedResult(safeCode(error), transport ? "model" : "setup"));
        const abort = () => finish(failedResult("CANCELLED"));
        const send = (message: unknown) => { guard(); transport!.send(message); };
        const checkLease = () => wait(() => host!.call("pluginAgent.check", { leaseId }));
        const projectInput = (): Omit<PluginRunInput, "onEvent"> => ({
          modelKey: input.modelKey,
          mode: "agent",
          permissionMode: input.permissionMode ?? "readOnly",
          ...(input.scope ? { scope: { ...(input.scope.readOnly !== undefined ? { readOnly: input.scope.readOnly } : {}), ...(input.scope.paths ? { paths: [...input.scope.paths] } : {}) } } : {}),
          thinkingLevel: input.thinkingLevel ?? "off",
          messages: input.messages.map(({ role, content }) => ({ role, content })),
          ...(input.system !== undefined ? { system: input.system } : {}),
          tools: [...(input.tools ?? [])],
          ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
          ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
        const readResult = (value: unknown): PluginRunResult => {
          if (!record(value) || typeof value.text !== "string" || !stopReasons.has(String(value.stopReason)) || !count(value.turns) || !count(value.toolCalls) || !record(value.usage) || !count(value.usage.inputTokens) || !count(value.usage.outputTokens) || typeof value.usage.incomplete !== "boolean") throw failure("RUN_PROTOCOL_ERROR");
          const usage = value.usage;
          if ((usage.cacheReadTokens !== undefined && !count(usage.cacheReadTokens)) || (usage.cacheWriteTokens !== undefined && !count(usage.cacheWriteTokens))) throw failure("RUN_PROTOCOL_ERROR");
          const result: PluginRunResult = {
            runId: context.runId, text: redact(value.text),
            stopReason: value.stopReason as PluginRunResult["stopReason"], turns: value.turns, toolCalls: value.toolCalls,
            usage: {
              inputTokens: usage.inputTokens as number, outputTokens: usage.outputTokens as number, incomplete: usage.incomplete as boolean,
              ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens as number } : {}),
              ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens as number } : {}),
            },
          };
          if (record(value.error)) {
            const stage = value.error.stage;
            result.error = { code: safeCode(value.error), stage: stage === "context" || stage === "validation" || stage === "tool" || stage === "finalize" || stage === "setup" ? stage : "model", retryable: value.error.retryable === true };
            if (typeof value.error.toolName === "string" && nativeTools.has(value.error.toolName)) result.error.toolName = value.error.toolName;
            if (count(value.error.turn)) result.error.turn = value.error.turn;
          }
          if (Array.isArray(value.undeliveredMessageIds)) {
            const ids = value.undeliveredMessageIds.filter((id): id is string => typeof id === "string" && messageIds.has(id));
            result.undeliveredMessageIds = [...new Set(ids)];
            result.pendingMessageCount = result.undeliveredMessageIds.length;
          }
          return result;
        };
        const handleMessage = async (message: unknown, provider: RuntimeProviderConfig, tools: Lease["tools"]) => {
          guard();
          if (!record(message)) throw failure("RUN_PROTOCOL_ERROR");
          await checkLease();
          guard();
          if (message.type === "event") {
            const event = message.event;
            if (!record(event)) throw failure("RUN_PROTOCOL_ERROR");
            let output: PluginRunEvent;
            if (event.type === "text" && typeof event.text === "string") {
              if (text.length + textTail.length + event.text.length > 4 * 1024 * 1024) throw failure("RUN_PROTOCOL_ERROR");
              const delta = redactDelta(event.text);
              if (!delta) return;
              text += delta;
              output = { runId: context.runId, type: "text", text: delta };
            } else if (event.type === "turn" && count(event.turn)) {
              turns = event.turn;
              output = { runId: context.runId, type: "turn", turn: turns };
            } else if (event.type === "tool" && typeof event.name === "string" && tools.some((tool) => tool.name === event.name)) {
              output = { runId: context.runId, type: "tool", name: event.name };
            } else if (event.type === "state" && typeof event.state === "string" && stopReasons.has(event.state)) {
              // Terminal child states are advisory; only the result completes the run.
              return;
            } else if (event.type === "state" && ["running", "paused", "stopping", "finished"].includes(String(event.state))) {
              output = { runId: context.runId, type: "state", state: String(event.state) };
            } else throw failure("RUN_PROTOCOL_ERROR");
            guard();
            context.onEvent(output);
          } else if (message.type === "tool" || message.type === "auth") {
            if (typeof message.id !== "string" || !message.id || message.id.length > 256 || requests.has(message.id) || requests.size >= 4096) throw failure("RUN_PROTOCOL_ERROR");
            requests.add(message.id);
            if (message.type === "auth") {
              if (provider.authKind !== OAUTH_AUTH_KIND || !dependencies.vendorOAuth) throw failure("PERMISSION_DENIED");
              const auth = await wait(() => dependencies.vendorOAuth!.resolveAuth(provider.id));
              guard();
              rememberAuth(auth);
              send({ type: "authResult", id: message.id, auth });
            } else {
              if (typeof message.name !== "string" || !tools.some((tool) => tool.name === message.name) || !record(message.args)) throw failure("PERMISSION_DENIED");
              guard();
              toolCalls += 1;
              const execution = Promise.resolve().then(() => wait(() => host!.call("pluginAgent.execute", { leaseId, toolCallId: message.id, toolName: message.name, args: message.args })));
              activeExecutions.add(execution);
              try {
                const result = await execution;
                guard();
                send({ type: "toolResult", id: message.id, result });
              } finally { activeExecutions.delete(execution); }
            }
          } else if (message.type === "result") {
            guard();
            const result = readResult(message.result);
            if (textTail) {
              const tail = redact(textTail);
              textTail = "";
              text += tail;
              guard();
              context.onEvent({ runId: context.runId, type: "text", text: tail });
            }
            finish(result);
          } else throw failure("RUN_PROTOCOL_ERROR");
        };
        const setup = async () => {
          guard();
          const slash = input.modelKey.indexOf("/");
          const thinkingLevel = input.thinkingLevel ?? "off";
          if (slash <= 0 || slash === input.modelKey.length - 1 || !thinkingLevels.has(thinkingLevel) || (input.tools ?? []).some((name) => !nativeTools.has(name))) throw failure("INVALID_ARGUMENT");
          const timeoutMs = input.timeoutMs ?? 120_000;
          if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw failure("INVALID_ARGUMENT");
          const providerId = input.modelKey.slice(0, slash);
          const modelId = input.modelKey.slice(slash + 1);
          timer = setTimeout(() => finish(failedResult("TIMEOUT")), timeoutMs);
          heartbeat = setInterval(() => {
            if (checking || stopped) return;
            try { guard(); } catch (error) { fail(error); return; }
            if (!leaseId) return;
            checking = true;
            void checkLease().catch(fail).finally(() => { checking = false; });
          }, 1000);
          const lease = await wait(() => host!.call<Lease>("pluginAgent.begin", {
            pluginId: context.pluginId, runId: context.runId,
            ...(context.root !== null ? { root: context.root } : {}),
            ...(input.scope?.paths ? { paths: [...input.scope.paths] } : {}),
            readOnly: input.permissionMode !== "acceptEdits" || input.scope?.readOnly === true,
            tools: [...(input.tools ?? [])], timeoutMs,
          }).then((value) => {
            if (record(value) && typeof value.leaseId === "string" && value.leaseId) {
              leaseId = value.leaseId;
              if (stopped) void releaseLease();
            }
            return value;
          }));
          guard();
          if (!leaseId || !Array.isArray(lease.tools) || lease.tools.some((tool) => !record(tool) || typeof tool.name !== "string" || !(input.tools ?? []).includes(tool.name as NonNullable<PluginRunInput["tools"]>[number]) || typeof tool.description !== "string" || !record(tool.parameters))) throw failure("RUN_PROTOCOL_ERROR");
          if (new Set(lease.tools.map(tool => tool.name)).size !== lease.tools.length || (input.tools ?? []).some(name => !lease.tools.some(tool => tool.name === name))) throw failure("RUN_PROTOCOL_ERROR");
          const settings = await wait(() => host!.call<AppSettings>("settings.get"));
          guard();
          const launch = await wait(() => dependencies.resolveAgentRuntimeLaunch(`plugin-run:${context.runId}`, {}, settings, { mode: "agent", providerId, modelId, thinkingLevel }));
          guard();
          const binding = launch.sidecarParams.provider;
          if (launch.providerId !== providerId || launch.modelId !== modelId || binding.id !== providerId || binding.modelId !== modelId || launch.sidecarParams.thinkingLevel !== thinkingLevel || !binding.supportedThinkingLevels.includes(thinkingLevel) || binding.extensionAgentKey) throw failure("MODEL_UNAVAILABLE");
          if (binding.authKind === OAUTH_AUTH_KIND && !dependencies.vendorOAuth) throw failure("AUTH_FAILED");
          const provider: RuntimeProviderConfig = {
            id: binding.id, name: binding.name, modelId: binding.modelId, apiKey: binding.apiKey,
            authKind: binding.authKind, vendorKey: binding.vendorKey, baseUrl: binding.baseUrl,
            apiStyle: binding.apiStyle, supportsReasoning: binding.supportsReasoning,
            supportedThinkingLevels: [...binding.supportedThinkingLevels], modelConfig: binding.modelConfig,
            ...(binding.headers ? { headers: { ...binding.headers } } : {}),
          };
          rememberAuth(provider);
          await checkLease();
          guard();
          transport = (dependencies.createTransport ?? createPluginRunTransport)({
            onError: (code) => fail(failure(code)),
            onMessage: (message) => {
              if (stopped) return;
              try { guard(); } catch (error) { fail(error); return; }
              if (++pending > 64) { fail(failure("RUN_PROTOCOL_ERROR")); return; }
              queue = queue.then(() => handleMessage(message, provider, lease.tools)).catch(fail).finally(() => { pending -= 1; });
              return queue;
            },
          });
          if (stopped) { void Promise.resolve(transport.close()).catch(() => {}); return; }
          guard();
          send({ type: "start", input: projectInput(), runId: context.runId, provider, thinkingLevel, tools: lease.tools });
          if (stopped) return;
          unsubscribe = context.onControl((control) => {
            try {
              guard();
              const messages = control.messages?.map(({ id, role, content }) => ({ id, role, content }));
              for (const message of messages ?? []) messageIds.add(message.id);
              send({ type: "control", action: control.action, ...(messages ? { messages } : {}) });
            } catch (error) { fail(error); }
          });
          if (stopped) unsubscribe();
        };
        context.signal.addEventListener("abort", abort, { once: true });
        if (context.signal.aborted) abort();
        else void setup().catch(fail);
      });
    },
  };
}
