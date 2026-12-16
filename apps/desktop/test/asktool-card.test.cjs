const {createRequire}=require('node:module');
const req=createRequire(require('node:path').join(__dirname, '../package.json'));
const ts=req('typescript');const fs=require('node:fs');const assert=require('node:assert/strict');const test=require('node:test');
const root=require('node:path').join(__dirname, '../src/');
const src=fs.readFileSync(require('node:path').join(__dirname,'../../../packages/chat-ui/src/question-card.tsx'),'utf8');
function harness(questions,queued=0){
 let state=[],cursor=0,sent=[];
 const element=(type,props)=>typeof type==='function'?type(props):({type,props});
 const mocks={'@asterdesk/shared':require('../../../packages/shared/dist/index.js'),'react':{useMemo:f=>f(),useState:init=>{const i=cursor++;if(!(i in state))state[i]=typeof init==='function'?init():init;return[state[i],v=>state[i]=typeof v==='function'?v(state[i]):v]}},'react/jsx-runtime':{jsx:element,jsxs:element},'react-i18next':{useTranslation:()=>({t:k=>k})},'../stores/app-store':{useAppStore:fn=>fn({resolveAsk:async(...a)=>sent.push(a),showToast:()=>{}})},'./ui':{Button:'button'}};
 mocks.react.useLayoutEffect=()=>{};mocks.react.useId=()=> 'fixture-title';
 mocks.react.useRef=value=>mocks.react.useState(()=>({current:value}))[0];
 const viewExports={};
 mocks.react.createElement=(type,props,...children)=>element(type,{...props,children});
 const sharedUi=require('../../../packages/shared/dist/chat-ui.js');
 new Function('require','exports',ts.transpileModule(fs.readFileSync(require('node:path').join(__dirname,'../../../packages/chat-ui/src/shared-chat-view.tsx'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2023}}).outputText)(id=>id==='@asterdesk/shared'?sharedUi:mocks[id],viewExports);
 mocks['./shared-chat-view.js']=viewExports;mocks['./button.js']={Button:'button'};
 const exp={};new Function('require','exports',ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2023}}).outputText)(id=>{assert.ok(id in mocks,id);return mocks[id]},exp);
 return {render(props={}){cursor=0;return exp.QuestionCard({request:{requestId:'fixture',questions},queued,t:k=>k,onSubmit:async answers=>{sent.push(['session',{answers}])},onError:()=>{},...props})},sent};
}
function all(node){if(!node||typeof node!=='object')return[];if(Array.isArray(node))return node.flatMap(all);return[node,...all(node.props?.children)]}
const q={question:'请选择',options:['选项一','选项二']};
const options=t=>all(t).filter(n=>n.props?.className?.split(' ').includes('asktool-option')&&n.type==='button'&&!n.props.className.includes('asktool-custom-option'));
test('single question is compact and multiple questions retain navigation',()=>{const single=all(harness([q]).render());assert.ok(!single.some(n=>n.props?.className==='asktool-indicators'));const multi=all(harness([q,q]).render());assert.ok(multi.some(n=>n.props?.className==='asktool-indicators'));});
test('single select replaces previous answer and exposes pressed state',()=>{const h=harness([q]);options(h.render())[0].props.onClick();let o=options(h.render());assert.equal(o[0].props['aria-checked'],true);o[1].props.onClick();o=options(h.render());assert.equal(o[0].props['aria-checked'],false);assert.equal(o[1].props['aria-checked'],true);});
test('multi select retains both answers',()=>{const h=harness([{...q,multiSelect:true}]);options(h.render())[0].props.onClick();options(h.render())[1].props.onClick();assert.ok(options(h.render()).every(n=>n.props['aria-pressed']));});
test('custom answer retains input and submits text',async()=>{const h=harness([q]);const custom=all(h.render()).filter(n=>n.type==='button'&&n.props?.className?.includes('asktool-option')).at(-1);custom.props.onClick();const input=all(h.render()).find(n=>n.type==='input');assert.ok(input);input.props.onChange({target:{value:'自定义答案'}});const tree=h.render();assert.equal(all(tree).find(n=>n.type==='input').props.value,'自定义答案');const submit=all(tree).find(n=>n.props?.variant==='primary');assert.ok(submit);await submit.props.onClick();assert.equal(h.sent.length,1);assert.match(JSON.stringify(h.sent),/自定义答案/);});
test('shared choice marks are decorative and selected center uses theme color',()=>{const h=harness([q]);const marks=all(h.render()).filter(n=>n.props?.className?.split(' ').includes('chat-choice-indicator'));assert.equal(marks.length,3);assert.ok(marks.every(n=>n.props['aria-hidden']==='true'));options(h.render())[0].props.onClick();assert.equal(all(h.render()).filter(n=>n.props?.className==='chat-choice-content is-selected').length,1);const {sharedChatCss}=require('../../../packages/shared/dist/chat-ui.js');assert.match(sharedChatCss,/is-selected \.chat-choice-dot/);assert.match(sharedChatCss,/is-selected \.chat-choice-indicator\{border-color:var\(--ds-accent/);assert.match(sharedChatCss,/is-selected \.chat-choice-dot\{[^}]*border:solid var\(--chat-ui-on-primary/);assert.doesNotMatch(sharedChatCss,/is-selected \.chat-choice-dot\{[^}]*--ds-success/);});

const customInput=h=>all(h.render()).find(n=>n.type==='input');
function enterEvent(overrides={}) {return {key:'Enter',nativeEvent:{isComposing:false,keyCode:13},prevented:false,stopped:false,preventDefault(){this.prevented=true},stopPropagation(){this.stopped=true},...overrides};}
function openCustom(h,text='custom answer') {all(h.render()).find(n=>n.props?.className?.includes('asktool-custom-option')).props.onClick();customInput(h).props.onChange({target:{value:text}});}
test('custom Enter confirms without bubbling or repeated submission',()=>{
 const h=harness([q]);openCustom(h);
 const e=enterEvent();customInput(h).props.onKeyDown(e);
 assert.equal(e.prevented,true);assert.equal(e.stopped,true);
 assert.equal(h.sent.length,1);assert.deepEqual(h.sent[0][1].answers,[['custom answer']]);
 const input=customInput(h);assert.equal(input.props.disabled,true);input.props.onKeyDown(enterEvent());assert.equal(h.sent.length,1);
});
test('Enter advances multi-question cards and submits only the last question',()=>{
 const h=harness([q,q]);openCustom(h,'first');customInput(h).props.onKeyDown(enterEvent());assert.equal(h.sent.length,0);
 openCustom(h,'second');customInput(h).props.onKeyDown(enterEvent());assert.equal(h.sent.length,1);assert.deepEqual(h.sent[0][1].answers,[['first'],['second']]);
});
test('IME confirmation, modifiers, other keys and key repeat do not submit',()=>{
 for(const overrides of [{nativeEvent:{isComposing:true,keyCode:13}},{nativeEvent:{isComposing:false,keyCode:229}},{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{key:'a'},{repeat:true}]) {
  const h=harness([q]);openCustom(h);customInput(h).props.onKeyDown(enterEvent(overrides));assert.equal(h.sent.length,0,JSON.stringify(overrides));
 }
});
test('empty custom Enter does not silently skip the question',()=>{
 const h=harness([q]);openCustom(h,'   ');customInput(h).props.onKeyDown(enterEvent());assert.equal(h.sent.length,0);
});

const richQuestion = {...q, optionDetails:q.options.map((option,i)=>({option,description:`Description ${i}`,imageUrl:`https://example.com/${i}.png`,sourceUrl:`https://example.com/${i}`,facts:[{label:'Status',value:'Unverified'}]}))};
const byClass = (tree,name) => all(tree).find(n=>n.props?.className===name);
const byLabel = (tree,label) => all(tree).find(n=>n.props?.['aria-label']===label);
const imageIn = tree => all(tree).find(n=>n.type==='img');
test('rich cards auto-load only the visible image after opening, without selecting or submitting',()=>{
 const h=harness([richQuestion]);
 assert.equal(imageIn(h.render()),undefined);
 byClass(h.render(),'asktool-stack-front').props.onClick();
 let tree=h.render(),image=imageIn(tree);
 assert.equal(image.props.src,'https://example.com/0.png');assert.equal(image.props.referrerPolicy,'no-referrer');
 assert.equal(byClass(tree,'asktool-choice-image').props['aria-busy'],true);
 assert.ok(!all(tree).some(n=>n.props?.children==='askTool.loadImage'));
 assert.equal(all(tree).filter(n=>n.type==='img').length,1);
 image.props.onLoad();assert.equal(byClass(h.render(),'asktool-choice-image').props['aria-busy'],false);
 assert.equal(options(h.render())[0].props['aria-checked'],false);assert.deepEqual(h.sent,[]);
 byLabel(h.render(),'askTool.nextCandidate').props.onClick();
 tree=h.render();assert.equal(imageIn(tree).props.src,'https://example.com/1.png');
 assert.equal(all(tree).filter(n=>n.type==='img').length,1);
 assert.equal(options(tree)[0].props['aria-checked'],false);assert.deepEqual(h.sent,[]);
 imageIn(tree).props.onError();tree=h.render();assert.equal(imageIn(tree),undefined);
 assert.ok(all(tree).some(n=>n.props?.children==='askTool.imageUnavailable'));
 assert.ok(all(tree).some(n=>n.type==='p'&&n.props.children==='Description 1'));
 assert.ok(all(tree).some(n=>n.type==='dd'&&n.props.children==='Unverified'));
 assert.equal(all(tree).find(n=>n.type==='a').props.href,'https://example.com/1');
 options(tree)[0].props.onClick();
 byLabel(h.render(),'askTool.previousCandidate').props.onClick();
 assert.equal(imageIn(h.render()).props.src,'https://example.com/0.png');
 assert.equal(byClass(h.render(),'asktool-choice-image').props['aria-busy'],false);
 byClass(h.render(),'asktool-dialog-close').props.onClick();assert.equal(imageIn(h.render()),undefined);
 byClass(h.render(),'asktool-stack-front').props.onClick();assert.equal(imageIn(h.render()).props.src,'https://example.com/0.png');
 byLabel(h.render(),'askTool.nextCandidate').props.onClick();tree=h.render();
 assert.equal(imageIn(tree),undefined);assert.ok(all(tree).some(n=>n.props?.children==='askTool.imageUnavailable'));
 assert.equal(options(tree)[0].props['aria-checked'],true);assert.deepEqual(h.sent,[]);
 all(tree).find(n=>n.props?.variant==='primary').props.onClick();assert.deepEqual(h.sent[0][1].answers,[[q.options[1]]]);
});
test('visible image loads and settles while answer controls are disabled/read-only',()=>{
 const h=harness([richQuestion]);assert.equal(imageIn(h.render({disabled:true})),undefined);
 byClass(h.render(),'asktool-stack-front').props.onClick();
 let tree=h.render({disabled:true});assert.equal(imageIn(tree).props.src,'https://example.com/0.png');
 assert.equal(options(tree)[0].props.disabled,true);
 imageIn(tree).props.onLoad();tree=h.render({disabled:true});
 assert.equal(byClass(tree,'asktool-choice-image').props['aria-busy'],false);
 options(tree)[0].props.onClick();byLabel(tree,'askTool.nextCandidate').props.onClick();
 all(tree).find(n=>n.props?.variant==='primary').props.onClick();
 tree=h.render({disabled:true});assert.equal(imageIn(tree).props.src,'https://example.com/0.png');
 assert.equal(options(tree)[0].props['aria-checked'],false);assert.deepEqual(h.sent,[]);
});
test('unsafe image URLs fall back to usable text-only options without an image',()=>{
 for(const imageUrl of ['http://example.com/a.png','javascript:alert(1)','data:image/png;base64,abc','https://user:secret@example.com/a.png']) {
  const h=harness([{...q,optionDetails:[{option:q.options[0],description:'Unsafe image',imageUrl},{option:q.options[1],description:'Safe text detail'}]}]);
  assert.equal(byClass(h.render(),'asktool-stack-front'),undefined,imageUrl);
  assert.equal(options(h.render()).length,2);
  assert.equal(imageIn(h.render()),undefined,imageUrl);
 }
});

test('rich dialog header is only the question and close; navigation flanks expanded content',()=>{
 const h=harness([richQuestion]);byClass(h.render(),'asktool-stack-front').props.onClick();
 const tree=h.render(),heading=byClass(tree,'asktool-dialog-heading'),nav=byClass(tree,'asktool-candidate-nav');
 assert.deepEqual(heading.props.children.map(n=>n.type),['h2','button']);
 assert.equal(heading.props.children[0].props.children,q.question);
 assert.deepEqual(nav.props.children.map(n=>n.type),['button','div','button']);
 assert.equal(nav.props.children[1].props.className,'asktool-candidate-detail');
 assert.equal(nav.props.children[0].props['aria-label'],'askTool.previousCandidate');
 assert.equal(nav.props.children[2].props['aria-label'],'askTool.nextCandidate');
 assert.ok(byClass(byClass(tree,'asktool-dialog-footer'),'asktool-candidate-position'));
 assert.ok(!all(nav).some(n=>n.type==='details'||n.type==='summary'));
});
test('option tabs switch the active comparison candidate without selecting an answer',()=>{
 const h=harness([richQuestion]);byClass(h.render(),'asktool-stack-front').props.onClick();
 const tabs=tree=>all(tree).filter(n=>n.props?.className?.split(' ').includes('asktool-compare-tab'));
 let list=tabs(h.render());assert.equal(list.length,richQuestion.options.length);
 assert.equal(list[0].props['aria-pressed'],true);assert.ok(list[0].props.className.includes('is-active'));
 list[1].props.onClick();list=tabs(h.render());
 assert.equal(list[0].props['aria-pressed'],false);assert.equal(list[1].props['aria-pressed'],true);
 assert.ok(list[1].props.className.includes('is-active'));
 assert.equal(byClass(h.render(),'asktool-candidate-detail').props['aria-label'],richQuestion.options[1]);
 assert.deepEqual(h.sent,[]);
});
test('multi selections and custom draft survive closing and reopening the side-navigation dialog',()=>{
 const h=harness([{...richQuestion,multiSelect:true}]);byClass(h.render(),'asktool-stack-front').props.onClick();
 options(h.render())[0].props.onClick();byLabel(h.render(),'askTool.nextCandidate').props.onClick();
 options(h.render())[0].props.onClick();openCustom(h,'Retained custom answer');
 byClass(h.render(),'asktool-dialog-close').props.onClick();assert.deepEqual(h.sent,[]);
 byClass(h.render(),'asktool-stack-front').props.onClick();
 assert.equal(customInput(h).props.value,'Retained custom answer');assert.equal(options(h.render())[0].props['aria-checked'],true);
 byLabel(h.render(),'askTool.previousCandidate').props.onClick();assert.equal(options(h.render())[0].props['aria-checked'],true);
 all(h.render()).find(n=>n.props?.variant==='primary').props.onClick();
 assert.deepEqual(h.sent[0][1].answers,[[...q.options,'Retained custom answer']]);
});
