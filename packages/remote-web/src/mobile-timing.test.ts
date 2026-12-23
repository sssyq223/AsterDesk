import { describe, expect, it } from "vitest";
import { groupHistoryTurns } from "../browser/history";
import { mobileClientHtml } from "./mobile-client";

const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string) {
 const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
 if (first < 0 || last < first) throw Error(`Missing script section ${start}`);
 return source.slice(first, last);
}
const api = new Function(`
 const text=value=>String(value??''),sessionMessageDisplayText=()=>'',isUserQueuedPrompt=()=>false;
 const countTurnProcessSteps=()=>0,hostedSearchRounds=()=>[];
 ${section('function messageText(', 'function formatElapsed(')}
 ${section('function turnProcessMetrics(', 'let transcriptScrollSignature=')}
 return {normalizeItem,turnProcessMetrics};
`)();
const at = (ms: number) => new Date(ms).toISOString();
function history(tool: Record<string, unknown>) {
 const rows = [
  { id: 'request', turnId: 'turn', itemType: 'message', createdAt: at(1000), content: { role: 'user', content: 'Repair' } },
  { id: 'answer', turnId: 'turn', itemType: 'message', createdAt: at(1000), content: { role: 'assistant', content: 'Working', responseDurationMs: 5000 } },
  tool,
 ].map(api.normalizeItem);
 return groupHistoryTurns(rows)[0];
}

describe('mobile historical elapsed timing', () => {
 it.each([
  { toolCompletedAt: at(14000) },
  { toolDurationMs: 8000 },
 ])('includes the final tool interval when opening history: %o', timing => {
  const group = history({ id: 'tool', turnId: 'turn', itemType: 'message', createdAt: at(6000), content: { role: 'tool', content: 'done', ...timing } });
  expect(api.turnProcessMetrics(group).durationMs).toBe(13000);
 });
 it('retains timing on protocol tool items too', () => {
  const group = history({ id: 'tool', turnId: 'turn', itemType: 'tool', status: 'completed', createdAt: at(6000), content: { toolName: 'Bash', result: 'done', toolDurationMs: 8000, toolCompletedAt: at(14000) } });
  expect(api.turnProcessMetrics(group).durationMs).toBe(13000);
 });
 it('does not charge later manual compaction or child work to the settled turn', () => {
  const group = history({ id: 'tool', turnId: 'turn', itemType: 'tool', createdAt: at(6000), content: { toolName: 'Read', result: 'done' } });
  group.responses.push({ id: 'compaction', role: 'compaction', createdAt: at(90000) });
  group.responses.push({ id: 'child', role: 'tool', parentToolCallId: 'parent', createdAt: at(95000) });
  expect(api.turnProcessMetrics(group).durationMs).toBe(5000);
 });
});
