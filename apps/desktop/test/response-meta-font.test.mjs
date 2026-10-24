import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
const require=createRequire(import.meta.url);
const {parse}=createRequire(require.resolve("vite"))("postcss");
test("only model and behavior labels use the next smaller type step",()=>{
 const css=parse(readFileSync(new URL("../src/styles/chat-readability.css",import.meta.url),"utf8"));
 const rules=[];css.walkRules(rule=>{if(rule.selector===".thread-content .message-meta-chip:is(.model, .mode)")rules.push(rule)});
 assert.equal(rules.length,1);
 assert.deepEqual(rules[0].nodes.filter(n=>n.type==="decl").map(n=>[n.prop,n.value]),[["font-size","var(--text-md)"]]);
 const tokens=readFileSync(new URL("../src/styles/tokens.css",import.meta.url),"utf8");
 assert.match(tokens,/--text-md: calc\(13px \* var\(--font-scale\)\)/);
 assert.match(tokens,/--text-base: calc\(14px \* var\(--font-scale\)\)/);
});
