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
 // Hover must stay in the resting fill's own family. Two earlier attempts were
 // wrong in opposite directions and both read as a colour swap: taking
 // `--ds-accent-hover` painted a saturated tone (near-white in dark), and a
 // plain `brightness()` bump clipped the already-pale fill to white. Mixing 10%
 // of the ink is the one gesture that reads the same in both themes.
 const hover=(property)=>value(css,".permission-card-actions .btn:hover:not(:disabled)",property)?.replace(/\s+/g," ").trim();
 assert.equal(hover("background"),"color-mix( in oklab, var(--chat-ui-primary, var(--ds-accent)) 90%, var(--chat-ui-on-primary, var(--ds-bg-primary)) )");
 assert.equal(hover("filter"),undefined);
 assert.equal(value(css,".permission-card-actions .btn-primary","border-color"),undefined);
 assert.equal(value(css,".permission-card-actions .btn:focus-visible","outline"),"2px solid var(--ds-text-primary)");
});
