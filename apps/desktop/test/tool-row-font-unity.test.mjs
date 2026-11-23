import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const css=readFileSync(new URL('../../../packages/chat-ui/src/readability.css',import.meta.url),'utf8');
test('nested tool code inherits the prose metrics and ink',()=>{
 const rule=css.match(/\.thread-content \.tool-row :is\([^)]*\) code \{([^}]+)\}/);
 assert.ok(rule);
 for(const declaration of ['font-family: var(--font-sans);','font-size: inherit;','line-height: inherit;','color: inherit;']) assert.ok(rule[1].includes(declaration));
});
test('tool content follows prose ink without removing error semantics',()=>{
 assert.match(css,/\.tool-row-content:not\(\.is-error\)/);
 assert.match(css,/\.tool-match-line-text\) \{\s*color: var\(--ds-text-primary\);/);
});
test('body fenced code keeps the monospace face',()=>{
 const prose=readFileSync(new URL('../../../packages/chat-ui/src/prose.css',import.meta.url),'utf8');
 assert.match(prose,/\.prose-chat pre code,\s*\.prose-chat \.code-block code \{\s*font-family: var\(--font-mono\);/);
});
