const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(path.join(process.env.PI_SCRATCH_DIR, 'browser-check/node_modules/playwright'));
const root = process.env.ASTERDESK_TEST_ROOT;
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const base = read('packages/chat-ui/src/messages.css') + read('apps/desktop/src/styles/chat-shell.css') + read('apps/desktop/src/styles/chat-readability.css');
const assistant = read('apps/desktop/src/features/chat/transcript/assistant-conversation.css');
const row = (id, user = false, settled = true) => `<div id="${id}" class="message-row ${user ? 'user' : 'assistant assistant-turn'}" ${!user && settled ? 'data-turn-settled="true"' : ''}><div class="message-col">${user ? `<div class="message-bubble">${id}</div>` : `<div class="assistant-chat-replies"><div class="assistant-chat-bubble">${id}</div></div>`}<div class="message-meta-actions">23:12</div></div></div>`;
const marker = '<div class="assistant-time-marker"><time>23:45</time></div>';
(async () => {
 const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
 try {
  const page = await browser.newPage({viewport: {width: 900, height: 950}});
  const html = `<style>:root{--text-base:14px;--leading-chat:1.75;--ds-bg-secondary:#f5f6f8;--ds-text-primary:#333;--ds-text-muted:#687b92}body{font:14px Arial;margin:20px}section{width:640px;margin:auto} ${base}</style><section class="assistant-conversation">${row('user-first',true)}${row('assistant-first')}${row('user-second',true)}${row('assistant-second')}${marker}${row('user-after-time',true)}${row('assistant-after-time')}</section><section id="ordinary">${row('ordinary-answer')}${row('ordinary-user',true)}</section>`;
  await page.setContent(html);
  const normalBefore = await page.locator('#ordinary-user').evaluate(el => getComputedStyle(el).marginTop);
  await page.addStyleTag({content: assistant});
  const metrics = await page.evaluate(() => {
   const bubble = id => document.querySelector(`#${id} .message-bubble, #${id} .assistant-chat-bubble`).getBoundingClientRect();
   const gap = (a,b) => bubble(b).top - bubble(a).bottom;
   return {userToAssistant: gap('user-first','assistant-first'), assistantToUser: gap('assistant-first','user-second'), nextReply: gap('user-second','assistant-second'), timeBreak: gap('assistant-second','user-after-time'), normalMargin: getComputedStyle(document.querySelector('#ordinary-user')).marginTop};
  });
  assert.equal(metrics.userToAssistant, metrics.assistantToUser);
  assert.equal(metrics.nextReply, metrics.userToAssistant);
  assert(metrics.timeBreak > metrics.userToAssistant);
  assert.equal(metrics.normalMargin, normalBefore);
  assert.equal(metrics.normalMargin,'16px');
  await page.locator('#user-second').hover();
  assert.equal(await page.locator('#user-second .message-meta-actions').evaluate(el => getComputedStyle(el).opacity), '1');
  await page.screenshot({path:path.join(process.env.PI_SCRATCH_DIR,'assistant-spacing.png')});
  console.log('PASS: symmetric narrow gaps, larger time break, ordinary spacing unchanged, hover time retained', JSON.stringify(metrics));
 } finally {await browser.close();}
})().catch(e => {console.error(e);process.exitCode=1;});
