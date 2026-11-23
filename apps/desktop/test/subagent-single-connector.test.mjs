import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const css=readFileSync(new URL('../../../packages/chat-ui/src/messages.css',import.meta.url),'utf8');
test('one child uses a single centered connector without fan-out junctions',()=>{
  assert.match(css,/\.subagent-topology\s*\{[^}]*align-items: center;/);
  assert.match(css,/:has\(> \.subagent-topology-agents > \.subagent-topology-node:only-child\) > \.subagent-topology-agents\s*\{\s*padding-left: 0;/);
  assert.match(css,/:has\(> \.subagent-topology-agents > \.subagent-topology-node:only-child\) > \.subagent-topology-agents::before,\s*\.subagent-topology-agents > \.subagent-topology-node:only-child::before\s*\{\s*content: none;/);
  assert.match(css,/@container subagent-activity \(max-width: 520px\)[\s\S]*?:has\(> \.subagent-topology-agents > \.subagent-topology-node:only-child\) > \.subagent-topology-connector\s*\{\s*justify-self: center;\s*margin-left: 0;/);
});
