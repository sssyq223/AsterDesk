/** Retain keyed metadata only; external property names and values never become log fields. */
export type Digest = { hash: string; bytes: number };
type DigestValue = (value: unknown) => Digest;
type Fields = Readonly<Record<string, Digest>>;
export type MessageFingerprint = Digest & {
  role: string;
  type: string;
  sections: string[];
  fields: Fields;
};

const MESSAGE_FIELDS = ["role", "type", "content", "parts", "output", "arguments", "name", "id", "call_id",
  "tool_call_id", "tool_calls", "function_call", "reasoning", "summary", "encrypted_content", "status"] as const;
const REQUEST_GROUPS = {
  model: ["model"],
  instructions: ["system", "instructions", "systemInstruction"],
  tools: ["tools", "functions", "function_call", "tool_choice"],
  parallelTools: ["parallel_tool_calls"],
  affinity: ["prompt_cache_key", "prompt_cache_retention", "prompt_cache_options", "cache_control", "cachedContent", "safety_identifier", "user"],
  service: ["service_tier"],
  reasoning: ["reasoning", "reasoning_effort", "thinking"],
  sampling: ["temperature", "top_p", "top_k", "seed", "presence_penalty", "frequency_penalty", "logit_bias"],
  output: ["text", "response_format", "generationConfig"],
  outputLimit: ["max_output_tokens", "max_tokens", "max_completion_tokens"],
  continuation: ["previous_response_id", "conversation", "store", "truncation"],
  stream: ["stream", "stream_options", "include"],
} as const;
const SECTIONS = ["runtime", "active_memory", "optional_tools", "project", "memory", "delegation", "progress", "time"];

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function vocabulary(value: unknown, allowed: readonly string[]): string {
  return value === undefined ? "none" : typeof value === "string" && allowed.includes(value) ? value : "other";
}

function remainder(record: Record<string, unknown>, excluded: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !excluded.has(key)));
}

export function fingerprintMessage(value: unknown, digest: DigestValue): MessageFingerprint {
  const record = object(value);
  const role = vocabulary(record.role, ["system", "developer", "user", "assistant", "tool", "model", "function"]);
  const sections: string[] = [];
  if ((role === "system" || role === "developer") && typeof record.content === "string") {
    // Hints describe rendered, runtime-owned markers, never arbitrary section names.
    for (const name of SECTIONS) {
      if (record.content.includes(`system prompt section "asterdesk.prompt.${name}"`)) sections.push(name);
    }
    if (record.content.includes('system prompt section "asterdesk.recovery')) sections.push("recovery");
    if (record.content.includes('system prompt section "context_budget"')) sections.push("context_budget");
  }
  return { ...digest(value), role,
    type: vocabulary(record.type, ["message", "function_call", "function_call_output", "reasoning", "additional_tools",
      "tool_search_call", "tool_search_output", "configuration_update", "item_reference"]),
    sections,
    fields: { ...Object.fromEntries(MESSAGE_FIELDS.map(name => [name, digest([Object.hasOwn(record, name), record[name]])])),
      other: digest(remainder(record, new Set(MESSAGE_FIELDS))) },
  };
}

/** Cover every body property, including future/unknown provider options. */
export function fingerprintRequest(record: Record<string, unknown>, messageField: string, digest: DigestValue,
  headers?: Headers): Fields {
  const excluded = new Set<string>([messageField]);
  const fields: Record<string, Digest> = {};
  for (const [group, names] of Object.entries(REQUEST_GROUPS)) {
    fields[group] = digest(names.map(name => [Object.hasOwn(record, name), record[name]]));
    for (const name of names) excluded.add(name);
  }
  fields.messageFormat = digest(messageField);
  fields.other = digest(remainder(record, excluded));
  const auth: [string, string][] = [], routing: [string, string][] = [], other: [string, string][] = [];
  for (const entry of headers ?? []) {
    const name = entry[0].toLowerCase();
    if (name === "x-stainless-timeout") continue;
    const group = ["authorization", "api-key", "x-api-key", "cookie"].includes(name) ? auth
      : ["session_id", "x-session-id", "x-opencode-session-id", "openai-beta", "openai-organization", "openai-project"].includes(name) ? routing : other;
    group.push(entry);
  }
  fields.headerAuth = digest(auth.sort());
  fields.headerRouting = digest(routing.sort());
  fields.sdkTimeout = digest(headers?.get("x-stainless-timeout") ?? null);
  fields.headerOther = digest(other.sort());
  return fields;
}

export function changedFields(before: Fields, after: Fields): string[] {
  return Object.keys(before).filter(name => before[name].hash !== after[name]?.hash);
}

export function summarizeMessage(message: MessageFingerprint | undefined): object | null {
  return message ? { role: message.role, type: message.type, bytes: message.bytes, sections: message.sections } : null;
}
