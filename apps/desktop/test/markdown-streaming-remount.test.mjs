import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {segmentStreamingText} from '../../../packages/chat-ui/src/streaming-text.ts';
const text=readFileSync(new URL('../src/components/Markdown.tsx',import.meta.url),'utf8');
const streamingText=readFileSync(new URL('../../../packages/chat-ui/src/streaming-markdown.tsx',import.meta.url),'utf8');
const source=ts.createSourceFile('streaming-markdown.tsx',streamingText,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function declaration(name){return source.statements.find(n=>n.name?.getText(source)===name)?.getText(source).replace(/^export\s+/, '')}
function compile(body){return ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText}
function spanHarness(){
 let cutoff=0,initialized=false,value;
 const render=new Function('React','useContext','useState','StreamingCommittedPrefixContext',compile(declaration('StreamingSpan'))+'return StreamingSpan;')(
  {createElement:(tag,props)=>({tag,props})},()=>cutoff,init=>{if(!initialized){value=init();initialized=true}return[value,()=>{}]},{});
 return {render(props,prefix){cutoff=prefix;return render(props)},remount(){initialized=false}};
}
test('reparsed existing prose is opaque; a truly new run retains its fade',()=>{
 const h=spanHarness(),props={'data-streaming-start':2,className:'streaming-fade-segment',children:'already read'};
 const first=h.render(props,0);assert.equal(first.props.style,undefined);
 assert.equal(h.render(props,30).props.style,undefined,'a retained component must not interrupt its current fade');
 h.remount();const replaced=h.render(props,30);assert.equal(replaced.props.style.opacity,1);assert.equal(replaced.props.style.animation,'none');
 h.remount();assert.equal(h.render({...props,'data-streaming-start':30},30).props.style,undefined);
 h.remount();assert.equal(h.render({...props,'data-streaming-start':undefined},30).props.style.opacity,1,'unpositioned generated text must not replay a fade');
 h.remount();assert.equal(h.render(props,0).props.style,undefined,'nonappend reset uses a fresh frontier');
});
test('streaming segmentation preserves source starts and skips code/math trees',()=>{
 const skip=new Set(['code','kbd','math','pre','samp','script','style','svg','textarea']);
 const plugin=new Function('segmentStreamingText','STREAMING_TEXT_SKIP_TAGS',compile(declaration('rehypeStreamingTextSegments'))+'return rehypeStreamingTextSegments;')(segmentStreamingText,skip);
 const makeText=(value,offset)=>({type:'text',value,position:{start:{offset}}});
 const prose={type:'element',tagName:'strong',children:[makeText('已有文字 新内容',2)]};
 const code={type:'element',tagName:'code',children:[makeText('no fade',30)]};
 const math={type:'element',tagName:'math',children:[makeText('x+y',40)]};
 const tree={type:'root',children:[prose,code,math]};plugin()(tree);
 let offset=2;for(const span of prose.children){assert.equal(span.properties['data-streaming-start'],offset);offset+=span.children[0].value.length}
 assert.equal(prose.children.map(n=>n.children[0].value).join(''),'已有文字 新内容');
 assert.equal(code.children[0].type,'text');assert.equal(math.children[0].type,'text');
});
test('frontier is published after commit and pretty wrapping is disabled only for live prose',()=>{
 assert.match(text,/raw\.startsWith\(committedRaw\.current\) \? committedRaw\.current\.length : 0/);
 assert.match(text,/useLayoutEffect\(\(\) => \{ committedRaw\.current = raw; \}, \[raw\]\)/);
 assert.match(text,/StreamingCommittedPrefixContext\.Provider value=\{committedPrefix\}/);
 const css=readFileSync(new URL('../../../packages/chat-ui/src/prose.css',import.meta.url),'utf8');
 assert.match(css,/\.prose-chat-streaming\s*\{\s*text-wrap: wrap;/);
 assert.match(css,/\.prose-chat \{[^}]*text-wrap: wrap;/);
});
