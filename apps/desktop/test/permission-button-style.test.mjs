import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
const require=createRequire(import.meta.url);
const {parse}=createRequire(require.resolve("vite"))("postcss");
const read=name=>parse(readFileSync(new URL(name === "messages" ? "../../../packages/chat-ui/src/messages.css" : `../src/styles/${name}.css`,import.meta.url),"utf8"));
const value=(css,selector,property)=>{let result;css.walkRules(rule=>{if(rule.selectors.includes(selector))rule.walkDecls(property,d=>result=d.value)});return result};
test("permission actions use one filled primary, one outlined secondary and one quiet deny",()=>{
 const css=read("messages"),ui=read("ui-kit");
 // The base action is the quiet tier: no fill, no border paint, secondary ink.
 assert.equal(value(css,".permission-card-actions .btn","background"),"transparent");
 assert.equal(value(css,".permission-card-actions .btn","border"),"1px solid transparent");
 assert.equal(value(css,".permission-card-actions .btn","color"),"var(--ds-text-secondary)");
 assert.equal(value(css,".permission-card-actions .btn-ghost:hover:not(:disabled)","background"),"var(--ds-bg-hover)");
 assert.equal(value(css,".permission-card-actions .btn-ghost:hover:not(:disabled)","color"),"var(--ds-text-primary)");
 // The outlined secondary is a white key on the paper card, not a raised tile.
 assert.equal(value(css,".permission-card-actions .btn-secondary","border-color"),"var(--ds-border-subtle)");
 assert.equal(value(css,".permission-card-actions .btn-secondary","background"),"var(--ds-bg-elevated-opaque)");
 assert.equal(value(css,".permission-card-actions .btn-secondary","color"),"var(--ds-text-primary)");
 assert.equal(value(css,".permission-card-actions .btn-secondary:hover:not(:disabled)","background"),"var(--ds-bg-hover)");
 // Only the approving click carries the accent fill, and it matches the kit primary.
 for(const property of ["background","color"]) assert.equal(value(css,".permission-card-actions .btn-primary",property),value(ui,".btn-primary",property));
 assert.equal(value(css,".permission-card-actions .btn-primary:hover:not(:disabled)","background"),"var(--ds-accent-hover)");
 assert.equal(value(css,".permission-card-actions .btn-primary:hover:not(:disabled)","color"),"var(--ds-bg-primary)");
 assert.equal(value(css,".permission-card-actions .btn:focus-visible","outline"),"2px solid var(--ds-text-primary)");
});
