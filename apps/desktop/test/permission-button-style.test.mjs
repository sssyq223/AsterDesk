import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
const require=createRequire(import.meta.url);
const {parse}=createRequire(require.resolve("vite"))("postcss");
const read=name=>parse(readFileSync(new URL(name === "messages" ? "../../../packages/chat-ui/src/messages.css" : `../src/styles/${name}.css`,import.meta.url),"utf8"));
const value=(css,selector,property)=>{let result;css.walkRules(rule=>{if(rule.selectors.includes(selector))rule.walkDecls(property,d=>result=d.value)});return result};
test("all permission actions match the submit-answer button colors",()=>{
 const css=read("messages"),ui=read("ui-kit");
 for(const property of ["background","color"]) assert.equal(value(css,".permission-card-actions .btn",property),value(ui,".btn-primary",property));
 assert.equal(value(css,".permission-card-actions .btn:hover:not(:disabled)","background"),value(ui,".btn-primary:hover:not(:disabled)","background"));
 assert.equal(value(css,".permission-card-actions .btn:hover:not(:disabled)","color"),value(ui,".btn-primary","color"));
 assert.equal(value(css,".permission-card-actions .btn-primary","border-color"),undefined);
 assert.equal(value(css,".permission-card-actions .btn:focus-visible","outline"),"2px solid var(--ds-text-primary)");
});
