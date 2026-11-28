import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
const require=createRequire(import.meta.url);
const {parse}=createRequire(require.resolve("vite"))("postcss");
test("only model and behavior labels use the next smaller type step",()=>{
 const css=parse(readFileSync(new URL("../../../packages/chat-ui/src/readability.css",import.meta.url),"utf8"));
 const rules=[];css.walkRules(rule=>{if(rule.selector===".thread-content .message-meta-chip:is(.model, .mode)")rules.push(rule)});
 assert.equal(rules.length,1);
 assert.deepEqual(rules[0].nodes.filter(n=>n.type==="decl").map(n=>[n.prop,n.value]),[["font-size","var(--text-md)"]]);
 const tokens=readFileSync(new URL("../src/styles/tokens.css",import.meta.url),"utf8");
 const typography=readFileSync(new URL("../../../packages/chat-ui/src/typography.css",import.meta.url),"utf8");
 assert.match(typography,/--typography-md: 13px;/);
 assert.match(typography,/--typography-base: 14px;/);
 assert.match(tokens,/--text-md: calc\(var\(--typography-md\) \* var\(--font-scale\)\)/);
 assert.match(tokens,/--text-base: calc\(var\(--typography-base\) \* var\(--font-scale\)\)/);
});


test("plain model labels avoid rounded clipping while retaining ellipsis",()=>{
 const css=parse(readFileSync(new URL("../../../packages/chat-ui/src/messages.css",import.meta.url),"utf8"));
 const declarations=selector=>{const result={};css.walkRules(rule=>{if(rule.selector===selector)rule.walkDecls(d=>result[d.prop]=d.value)});return result};
 const model=declarations(".message-meta-chip.model");
 assert.equal(model["border-radius"],"0");
 assert.equal(model.overflow,"hidden");
 assert.equal(model["text-overflow"],"ellipsis");
 assert.equal(declarations(".message-meta-chip")["white-space"],"nowrap");
 assert.equal(declarations(".message-meta-chip")["border-radius"],"var(--radius-full)");
});
