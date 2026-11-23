const { createRequire } = require('node:module');
const { join } = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const test = require('node:test');
const req = createRequire(join(__dirname, '../package.json'));
const ts = req('typescript');
const sourceRoot = join(__dirname, '../../../packages/chat-ui/src');

// Execute the production shared JSX with the same lightweight hooks as asktool-card.
// This tests rendering/handlers, not native dialog layout or browser networking.
function harness(questions, answers, status = 'answered') {
  let state = [], cursor = 0, mountedKey;
  const element = (type, props, key) => {
    if (typeof type !== 'function') return { type, props };
    if (type.name === 'QuestionCardState' && key !== mountedKey) {
      mountedKey = key; state = []; cursor = 0;
    }
    return type(props);
  };
  const react = {
    memo: component => component,
    useMemo: fn => fn(), useLayoutEffect: () => {}, useId: () => 'decision-title',
    useState(init) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof init === 'function' ? init() : init;
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }];
    },
    useRef(value) { return this.useState(() => ({ current: value }))[0]; },
    createElement: (type, props, ...children) => element(type, { ...props, children }),
  };
  const mocks = {
    react,
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'fragment' },
    '@asterdesk/shared': require('../../../packages/shared/dist/index.js'),
    './button.js': { Button: 'button' },
  };
  // Compiled CommonJS invokes hooks unbound.
  react.useRef = value => react.useState(() => ({ current: value }))[0];
  const load = (file, overrides = {}) => {
    const exports = {};
    const output = ts.transpileModule(fs.readFileSync(join(sourceRoot, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
    }).outputText;
    new Function('require', 'exports', output)(id => {
      assert.ok(id in overrides || id in mocks, `Unexpected dependency: ${id}`);
      return overrides[id] ?? mocks[id];
    }, exports);
    return exports;
  };
  mocks['./shared-chat-view.js'] = load('shared-chat-view.tsx', {
    '@asterdesk/shared': require('../../../packages/shared/dist/chat-ui.js'),
  });
  mocks['./question-card.js'] = load('question-card.tsx');
  const { DecisionReceipt } = load('transcript.tsx');
  assert.equal(typeof DecisionReceipt, 'function');
  return {
    render(overrides = {}) {
      cursor = 0;
      return DecisionReceipt({ request: { requestId: 'history-1', questions }, answers, status,
        t: (key, options) => options?.defaultValue ?? (key === 'askTool.questionNumber' ? `Question ${options.number}` : key),
        ...overrides });
    },
  };
}
function all(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(all);
  return [node, ...all(node.props?.children)];
}
const byClass = (tree, name) => all(tree).find(node => node.props?.className?.split(' ').includes(name));
const byLabel = (tree, label) => all(tree).find(node => node.props?.['aria-label'] === label);
const image = tree => all(tree).find(node => node.type === 'img');
const values = tree => all(tree).filter(node => node.props?.className === 'asktool-recorded-value').map(node => node.props.children);
const open = h => { byClass(h.render(), 'asktool-decision-trigger').props.onClick(); return h.render(); };
const close = h => { byClass(h.render(), 'asktool-dialog-close').props.onClick(); return h.render(); };
const move = (h, direction) => { byLabel(h.render(), `askTool.${direction}Candidate`).props.onClick(); return h.render(); };
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function assertReadOnly(tree) {
  assert.ok(!all(tree).some(node => ['input', 'textarea', 'select', 'form'].includes(node.type)));
  assert.ok(!all(tree).some(node => node.props?.onChange || node.props?.onSubmit || node.props?.onDragStart || node.props?.draggable === true));
  assert.ok(!all(tree).some(node => /asktool-(decline|option|card-actions|custom-input)/.test(node.props?.className ?? '')));
  assert.ok(!all(tree).some(node => node.type === 'button' && ['askTool.submit', 'askTool.skip', 'askTool.decline', 'askTool.next'].includes(node.props.children)));
}
const plain = freeze({ question: 'Choose a route', options: ['Alpha', 'Beta', 'Gamma'] });
const rich = freeze({ ...plain, optionDetails: plain.options.map((option, i) => ({
  option, description: `Description ${i}`, imageUrl: `https://example.com/${i}.png`,
  sourceUrl: `https://example.com/${i}`, facts: [{ label: 'Evidence', value: 'Unverified' }],
})) });

test('collapsed receipt is icon + question + status + chevron, without external resources', () => {
  const h = harness([rich], [['Beta']]);
  const tree = h.render(), trigger = byClass(tree, 'asktool-decision-trigger');
  assert.equal(trigger.props['aria-expanded'], false);
  assert.equal(trigger.props['aria-haspopup'], 'dialog');
  assert.deepEqual(trigger.props.children.map(node => node.type), ['svg', 'span', 'span', 'svg']);
  assert.equal(byClass(tree, 'asktool-decision-title').props.children, plain.question);
  assert.equal(byClass(tree, 'asktool-decision-status').props.children, 'Answered');
  assert.ok(!all(tree).some(node => ['img', 'iframe', 'video', 'link', 'a', 'dialog'].includes(node.type) || node.props?.src));
  assertReadOnly(tree);
});

test('single recorded choice initially opens selected candidate; browsing and reopen retain immutable answer', () => {
  const answers = freeze([['Beta']]);
  const h = harness([rich], answers);
  let tree = open(h);
  assert.equal(image(tree).props.src, 'https://example.com/1.png');
  assert.equal(image(tree).props.referrerPolicy, 'no-referrer');
  assert.equal(byClass(tree, 'asktool-recorded-badge').props.children, 'Recorded answer');
  assert.deepEqual(values(tree), ['Beta']);
  const heading = byClass(tree, 'asktool-dialog-heading');
  assert.deepEqual(heading.props.children.map(node => node.type), ['h2', 'button']);
  assert.equal(heading.props.children[0].props.children, rich.question);
  assertReadOnly(tree);
  tree = move(h, 'next');
  assert.equal(image(tree).props.src, 'https://example.com/2.png');
  assert.equal(byClass(tree, 'asktool-recorded-badge'), undefined);
  assert.deepEqual(values(tree), ['Beta']);
  assert.equal(image(close(h)), undefined);
  tree = open(h);
  assert.equal(image(tree).props.src, 'https://example.com/2.png');
  assert.deepEqual(values(tree), ['Beta']);
  assert.equal(byClass(move(h, 'previous'), 'asktool-recorded-badge').props.children, 'Recorded answer');
  assert.deepEqual(answers, [['Beta']]);
});

test('multi-select and exact custom text are static badges, never editable or executable', () => {
  const custom = '  Custom answer\nKeep <script>literal</script> & whitespace  ';
  const answers = freeze([['Beta', 'Gamma', custom]]);
  const h = harness([{ ...rich, multiSelect: true }], answers);
  let called = 0;
  const extras = { onSubmit: () => called++, onError: () => called++, onReject: () => called++ };
  byClass(h.render(extras), 'asktool-decision-trigger').props.onClick();
  let tree = h.render(extras);
  assertReadOnly(tree);
  assert.deepEqual(values(tree), ['Beta', 'Gamma', custom]);
  assert.equal(all(tree).filter(node => node.props?.className === 'asktool-recorded-custom').length, 1);
  tree = move(h, 'next');
  assert.ok(byClass(tree, 'asktool-recorded-badge'));
  assert.deepEqual(values(tree), answers[0]);
  close(h); tree = open(h);
  assert.deepEqual(values(tree), answers[0]);
  assertReadOnly(tree);
  assert.equal(called, 0);
});

test('plain histories and custom-only answers reuse the readonly candidate dialog', () => {
  const h = harness([plain], [['My own route']]);
  let tree = open(h);
  assert.ok(all(tree).some(node => node.type === 'dialog'));
  assert.equal(byClass(tree, 'asktool-candidate-detail').props['aria-label'], 'Alpha');
  assert.equal(image(tree), undefined);
  assert.deepEqual(values(tree), ['My own route']);
  tree = move(h, 'next');
  assert.equal(byClass(tree, 'asktool-candidate-detail').props['aria-label'], 'Beta');
  assert.deepEqual(values(tree), ['My own route']);
  assertReadOnly(tree);
  close(h); assert.deepEqual(values(open(h)), ['My own route']);
});

test('successful skipped questions say unanswered, not declined or pending', () => {
  const h = harness([plain], [null], 'unanswered');
  assert.equal(byClass(h.render(), 'asktool-decision-status').props.children, 'Unanswered');
  let tree = open(h);
  assert.equal(byClass(tree, 'asktool-history-status').props.children[0], 'Unanswered');
  assert.deepEqual(values(tree), []);
  tree = move(h, 'next'); assertReadOnly(tree);
  close(h); tree = open(h);
  assert.equal(byClass(tree, 'asktool-history-status').props.children[0], 'Unanswered');
  assert.doesNotMatch(JSON.stringify(tree), /declined|pending|askTool\.decline/i);
});

test('null/untrusted outcomes say not confirmed and never invent a recorded choice', () => {
  for (const [answers, status] of [[null, 'interrupted'], [null, 'answered'], [[['Beta']], 'interrupted']]) {
    const h = harness([rich], answers, status);
    assert.equal(byClass(h.render(), 'asktool-decision-status').props.children, 'Not confirmed');
    let tree = open(h);
    assert.equal(byClass(tree, 'asktool-history-status').props.children[0], 'Not confirmed');
    assert.deepEqual(values(tree), []);
    tree = move(h, 'next'); assert.equal(image(tree).props.src, 'https://example.com/1.png');
    assert.equal(byClass(tree, 'asktool-recorded-badge'), undefined);
    assertReadOnly(tree);
    close(h); tree = open(h);
    assert.deepEqual(values(tree), []);
    assert.doesNotMatch(JSON.stringify(tree), /pending|declined/i);
  }
});

test('multiple questions remain open while browsing with per-question answered/unanswered state', () => {
  const questions = freeze([rich, { ...plain, question: 'Skipped question' }, { ...rich, question: 'Last question' }]);
  const answers = freeze([['Beta'], null, ['Gamma', 'Custom final']]);
  const h = harness(questions, answers);
  open(h);
  let nav = byClass(h.render(), 'asktool-history-navigation');
  assert.equal(nav.props.children[0].props.disabled, true);
  nav.props.children[1].props.onClick();
  let tree = h.render();
  assert.equal(byClass(tree, 'asktool-dialog-heading').props.children[0].props.children, 'Skipped question');
  assert.equal(byClass(tree, 'asktool-history-status').props.children[0], 'Unanswered');
  assert.deepEqual(values(tree), []);
  assert.equal(byClass(tree, 'asktool-decision-trigger').props['aria-expanded'], true);
  byClass(tree, 'asktool-history-navigation').props.children[1].props.onClick();
  tree = h.render();
  assert.equal(image(tree).props.src, 'https://example.com/2.png');
  assert.deepEqual(values(tree), ['Gamma', 'Custom final']);
  assert.equal(byClass(tree, 'asktool-history-navigation').props.children[1].props.disabled, true);
  const indicators = all(byClass(tree, 'asktool-indicators')).filter(node => node.type === 'button');
  assert.ok(indicators.every(node => !node.props.disabled));
  indicators[0].props.onClick();
  assert.deepEqual(values(h.render()), ['Beta']);
  close(h); assert.deepEqual(values(open(h)), ['Beta']);
  assert.deepEqual(answers, [['Beta'], null, ['Gamma', 'Custom final']]);
  assertReadOnly(h.render());
});

test('keyboard candidate browsing and Escape close never change historical answers', () => {
  const h = harness([plain], [['Beta']]);
  let tree = open(h), prevented = false, stopped = false;
  const dialog = all(tree).find(node => node.type === 'dialog');
  dialog.props.onKeyDown({ key: 'ArrowLeft', target: { closest: () => null }, nativeEvent: {},
    preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.ok(prevented && stopped);
  tree = h.render();
  assert.equal(byClass(tree, 'asktool-candidate-detail').props['aria-label'], 'Alpha');
  assert.deepEqual(values(tree), ['Beta']);
  all(tree).find(node => node.type === 'dialog').props.onCancel({ preventDefault() {}, stopPropagation() {} });
  assert.ok(!all(h.render()).some(node => node.type === 'dialog'));
  assert.deepEqual(values(open(h)), ['Beta']);
});

test('only visible image mounts; failures preserve details and never retry on reopen', () => {
  const h = harness([rich], [['Beta']]);
  let tree = open(h);
  assert.equal(all(tree).filter(node => node.type === 'img').length, 1);
  image(tree).props.onError(); tree = h.render();
  assert.equal(image(tree), undefined);
  assert.ok(all(tree).some(node => node.props?.children === 'askTool.imageUnavailable'));
  assert.ok(all(tree).some(node => node.type === 'p' && node.props.children === 'Description 1'));
  assert.ok(all(tree).some(node => node.type === 'dd' && node.props.children === 'Unverified'));
  const link = all(tree).find(node => node.type === 'a');
  assert.equal(link.props.rel, 'noopener noreferrer');
  assert.equal(link.props.referrerPolicy, 'no-referrer');
  assert.equal(link.props.target, '_blank');
  assert.deepEqual(values(tree), ['Beta']);
  tree = move(h, 'previous'); image(tree).props.onLoad();
  assert.equal(byClass(h.render(), 'asktool-choice-image').props['aria-busy'], false);
  tree = move(h, 'next'); assert.equal(image(tree), undefined);
  close(h); assert.equal(image(open(h)), undefined);
});

test('unsafe image metadata stays text-only in opened historical cards', () => {
  for (const url of ['http://example.com/a.png', 'javascript:alert(1)', 'data:image/png;base64,abc', 'https://user:secret@example.com/a.png']) {
    const h = harness([{ ...plain, optionDetails: [{ option: 'Beta', imageUrl: url }] }], [['Beta']]);
    assert.equal(image(h.render()), undefined);
    const tree = open(h);
    assert.equal(image(tree), undefined, url);
    assert.equal(byClass(tree, 'asktool-candidate-detail').props['aria-label'], 'Beta');
    assert.deepEqual(values(tree), ['Beta']);
    assertReadOnly(tree);
  }
});

test('replacement request or trusted result cannot inherit an old open dialog', () => {
  const h = harness([rich], [['Beta']]);
  open(h);
  let tree = h.render({ request: { requestId: 'history-2', questions: [rich] } });
  assert.equal(byClass(tree, 'asktool-decision-trigger').props['aria-expanded'], false);
  assert.equal(image(tree), undefined);
  open(h);
  tree = h.render({ answers: null, status: 'interrupted' });
  assert.equal(byClass(tree, 'asktool-decision-trigger').props['aria-expanded'], false);
  assert.equal(byClass(tree, 'asktool-decision-status').props.children, 'Not confirmed');
});
