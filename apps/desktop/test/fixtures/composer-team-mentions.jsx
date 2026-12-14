import { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { ComposerAutocomplete } from '../../src/components/ComposerAutocomplete';
import { ComposerInput } from '../../src/features/chat/composer/ComposerInput';
import { useComposerAutocomplete } from '../../src/hooks/use-composer-autocomplete';
import { state } from './composer-team-host';

let accepted;
function Picker({ value }) {
  const inputRef = useRef(null);
  const ac = useComposerAutocomplete({ value, cursor: value.length, composing: false, enabled: true });
  const accept = index => { accepted = ac.accept(index); };
  return <>
    <ComposerInput inputRef={inputRef} composerAc={ac} value={value} onAcceptCompletion={accept} inputBlocked={false}/>
    <ComposerAutocomplete anchorRef={inputRef} positionAnchorRef={inputRef} ac={ac} onAccept={accept}/>
  </>;
}

const root = createRoot(document.getElementById('root'));
const render = value => flushSync(() => root.render(<Picker value={value}/>));
const check = (test, message) => { if (!test) throw Error(message); };
const rows = () => [...document.querySelectorAll('[role=option]')];
const name = row => row.querySelector('.composer-ac-name').textContent;
function waitForRows() {
  return new Promise(resolve => {
    if (rows().length) return resolve();
    const changes = new MutationObserver(() => {
      if (rows().length) { changes.disconnect(); resolve(); }
    });
    changes.observe(document.body, {subtree: true, childList: true});
  });
}
async function verify() {
  await i18n.use(initReactI18next).init({ lng: 'zh', resources: {
    zh: { translation: { teamConversation: { mentionAll: '所有人' } } },
  } });
  render('@');
  await waitForRows();
  check(rows().some(row => name(row) === '@后端'), 'missing member without workspace');
  check(!rows().some(row => name(row) === '@Gone'), 'deleted session offered');
  const input = document.querySelector('[role=textbox]');
  input.focus();
  render('@Design');
  input.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, key: 'Enter', isComposing: true}));
  check(!accepted, 'IME committed a recipient');
  input.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, key: 'Tab'}));
  check(accepted?.value === '@"Product Lead" ' && !accepted.fileReference, 'role search and quoted insert');
  render(accepted.value + '@');
  check(!rows().some(row => name(row).includes('Product')), 'duplicate candidate');
  rows().find(row => name(row) === '@后端').dispatchEvent(new MouseEvent('mousedown', {bubbles: true, cancelable: true}));
  check(accepted.value === '@"Product Lead" @后端 ' && document.activeElement === input, 'second recipient or focus');
  render('@所有');
  input.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, key: 'Enter'}));
  check(accepted.value === '@all ', 'broadcast');
  render('body @');
  check(!rows().length, 'member offered inside body');
  state.workspace = {path: 'test'};
  render('body @web');
  await waitForRows();
  input.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, key: 'Tab'}));
  check(accepted.fileReference?.path === 'src/web.ts', 'file chip regressed');
  render('@');
  check(rows().some(row => name(row) === '@后端') && rows().some(row => name(row) === 'web.ts'), 'combined picker');
  state.activeSessionId = 'ordinary';
  render('@');
  check(rows().length === 1 && name(rows()[0]) === 'web.ts', 'ordinary session shows team');
  render('/review');
  await waitForRows();
  check(name(rows()[0]) === '/review', 'skill regressed');
  root.unmount();
  return 'ok';
}
globalThis.mentionChecks = verify().catch(error => String(error));
