import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
const css=readFileSync(new URL('../src/styles/composer-menus.css',import.meta.url),'utf8');
function block(width){const marker=`@container main-pane (max-width: ${width}px)`;const start=css.indexOf(marker);assert.ok(start>=0);let depth=0,begin=css.indexOf('{',start);for(let i=begin;i<css.length;i++){if(css[i]==='{')depth++;if(css[i]==='}'&&--depth===0)return css.slice(begin+1,i);}throw Error('unclosed container');}
test('medium conversation panes preserve grouped controls and permission and branch labels',()=>{
 const medium=block(760);assert.doesNotMatch(medium,/display: contents/);assert.match(block(520),/display: contents/);assert.doesNotMatch(medium,/composer-permission \.mode-chip > span[\s\S]*display: none/);assert.doesNotMatch(medium,/composer-branch-chip > span/);
});
test('only the smallest panes collapse permission and branch text, not model or context values',()=>{
 const narrow=block(520);assert.match(narrow,/composer-branch-chip > span[\s\S]*display: none/);assert.match(narrow,/composer-permission \.mode-chip > span[\s\S]*display: none/);assert.doesNotMatch(narrow,/context-inspector-ring-value|composer-model-thinking-model/);
});
