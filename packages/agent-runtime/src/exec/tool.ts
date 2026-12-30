import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { parseCodemodeSource, renderDeclarations, type CodemodeResult, type CodemodeTool } from "@earendil-works/pi-codemode";
import { Type } from "typebox";
import { EXEC_LIMITS, EXEC_TOOL_NAME, EXEC_READ_TOOL_NAMES, type ExecDetails } from "./limits.js";
import { NestedReadRunner, type ExecBindings } from "./nested-reads.js";
import { runExecSandbox, type ExecAssets } from "./sandbox.js";

export const EXEC_GUIDANCE = "Tool batching: when exec is available, every file read and search goes through exec, including a single operation. Call tools.Read, tools.ReadContext, tools.Glob and tools.Grep inside the script; these names are not direct tools and ToolSearch cannot activate them. Batch independent calls with Promise.all or Promise.allSettled. If exec is unavailable, use the native tools actually exposed by the current mode. Keep dependent edits and commands ordered. This applies to every model and API.";

const schema = Type.Object({
  code: Type.String({ maxLength: EXEC_LIMITS.maxCodeChars, description: "JavaScript async-function body. Use await, Promise.all, text(value), and return." }),
}, { additionalProperties: false });

function positive(value: number | undefined, fallback: number, maximum: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(Math.round(value), maximum)
    : fallback;
}

function scriptText(result: CodemodeResult): string {
  const parts = result.output.filter((item) => item.type === "text").map((item) => item.text);
  if (result.ok && result.value !== undefined) parts.push(JSON.stringify(result.value, null, 2));
  if (!result.ok) parts.push(`${result.error.kind}: ${result.error.message}`);
  if (result.output.some((item) => item.type === "image")) throw new Error("exec supports text output only; use native image tools for images.");
  return parts.join("\n");
}

/** An additive, model-independent read-only programming surface. */
export function createExecTool(bindings: ExecBindings, options: { assets?: ExecAssets } = {}): AgentTool<typeof schema, ExecDetails> {
  return {
    name: EXEC_TOOL_NAME,
    label: "exec",
    description: [
      "Run a JavaScript async-function body in an isolated QuickJS/WASM worker to batch independent read-only tools and summarize their results in one model round.",
      "Only currently available tools.Read, tools.ReadContext, tools.Glob, and tools.Grep are exposed. They keep their native argument schemas, validation, extension hooks, Host permissions, path restrictions, and output budgets. A tool resolves to its native text result and rejects on failure. await describeTool(name) returns a callable tool's schema; ALL_TOOLS lists the callable names.",
      "Use Promise.all for independent calls, or Promise.allSettled to retain individual failures. text(value), console.log(value), or return value produces text output. Await all tool calls; calls still pending when the script ends are cancelled and drained.",
      ...(bindings.tools().some(tool => tool.name === "Grep") ? ['Example: const results = await Promise.all([tools.Grep({pattern:"TODO",path:"apps/desktop/src",headLimit:10}), tools.Grep({pattern:"TODO",path:"packages/agent-runtime/src",headLimit:10}), tools.Grep({pattern:"TODO",path:"crates/host-core/src",headLimit:10})]); text(results);'] : []),
      "There is no Node, process, filesystem, network, import, or timer API. Bash, writes, plugins, models, and recursive exec are unavailable. Use their native tools separately when authorized.",
      `Limits: ${EXEC_LIMITS.maxCalls} tool calls, ${EXEC_LIMITS.maxConcurrentCalls} concurrent reads, 64 MiB VM heap, 32 KiB source. Optional first line: // @options: {"timeout_ms":60000,"max_output_tokens":8192}; hard caps are 120000 ms and 16384 output tokens.`,
      renderDeclarations({ tools: bindings.tools().filter((tool) => EXEC_READ_TOOL_NAMES.has(tool.name)).map((tool) => ({
        name: tool.name, description: tool.description, inputSchema: tool.parameters as Record<string, unknown>, outputSchema: { type: "string" },
        execute: () => { throw new Error("Declarations only"); },
      })) }),
    ].join("\n"),
    parameters: schema,
    executionMode: "sequential",
    execute: async (callId, params, signal, onUpdate): Promise<AgentToolResult<ExecDetails>> => {
      let runner: NestedReadRunner | undefined;
      let finished = false;
      const snapshot = (status: ExecDetails["status"]): ExecDetails => ({
        status,
        calls: runner?.calls.map((call) => ({ ...call })) ?? [],
        complete: runner?.calls.every((call) => call.status !== "running") ?? true,
      });
      const failed = (message: string, errorKind = "script"): AgentToolResult<ExecDetails> => {
        bindings.onFailure?.(callId);
        return { content: [{ type: "text", text: message }], details: { ...snapshot("failed"), errorKind }, ...(runner?.terminate ? { terminate: true } : {}) };
      };
      if (!bindings.allowed()) return failed("exec is unavailable in the current session mode.");
      if (typeof params.code !== "string" || params.code.length > EXEC_LIMITS.maxCodeChars) return failed("exec requires at most 32 KiB of JavaScript source.");
      let parsed: ReturnType<typeof parseCodemodeSource>;
      try { parsed = parseCodemodeSource(params.code); }
      catch (error) { return failed(error instanceof Error ? error.message : String(error)); }
      const timeoutMs = positive(parsed.options.timeoutMs, EXEC_LIMITS.defaultTimeoutMs, EXEC_LIMITS.maxTimeoutMs);
      const outputChars = parsed.options.maxOutputTokens === undefined
        ? EXEC_LIMITS.defaultOutputChars
        : Math.min(parsed.options.maxOutputTokens * 4, EXEC_LIMITS.maxOutputChars);
      runner = new NestedReadRunner(callId, bindings, () => {
        if (!finished) onUpdate?.({ content: [], details: snapshot("running") });
      });
      const readable = runner.readableTools();
      const tools: CodemodeTool[] = readable.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters as Record<string, unknown>,
        outputSchema: { type: "string" },
        execute: (args, context) => runner!.run(tool.name, args, context.signal),
      }));
      const globals: CodemodeTool[] = [{
        name: "describeTool",
        description: "Native argument schema of an available exec read tool.",
        execute: (name) => {
          if (typeof name !== "string") throw new Error("describeTool expects a tool name.");
          const tool = runner?.readableTools().find((candidate) => candidate.name === name);
          if (!tool) throw new Error(`${name} is not an available exec read tool.`);
          return { name: tool.name, description: tool.description, parameters: tool.parameters };
        },
      }];
      let result: CodemodeResult;
      try {
        result = await runExecSandbox({ code: parsed.code, tools, globals, timeoutMs, ...(signal ? { signal } : {}), ...options });
      } catch (error) {
        await runner.settle();
        finished = true;
        return failed(`exec sandbox failed: ${error instanceof Error ? error.message : String(error)}`, "sandbox");
      }
      await runner.settle();
      finished = true;
      let output: string;
      try { output = scriptText(result); }
      catch (error) { return failed(error instanceof Error ? error.message : String(error)); }
      const truncated = output.length > outputChars;
      if (truncated) output = `${output.slice(0, outputChars)}\n[exec output truncated; select a smaller result in the script.]`;
      if (!result.ok) bindings.onFailure?.(callId);
      const summary = runner.calls.map((call) => `${call.name}: ${call.status} (${call.durationMs ?? 0} ms)${call.error ? ` ${call.error}` : ""}`).join("; ");
      return {
        content: [{ type: "text", text: `${output || "Script completed without output."}\n\nCalls: ${summary || "none"}` }],
        details: { ...snapshot(result.ok ? "completed" : "failed"), ...(truncated ? { truncated: true } : {}), ...(!result.ok ? { errorKind: result.error.kind } : {}) },
        ...(runner.terminate ? { terminate: true } : {}),
      };
    },
  };
}
