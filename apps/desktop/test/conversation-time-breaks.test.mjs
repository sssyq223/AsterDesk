import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { conversationTimeBreaks: breaks, conversationTimeLabel: label } = await import('../src/lib/conversation-time-breaks.ts');
const { zhCN } = await import('../../../packages/i18n/src/locales/zh-CN/index.ts');
const at = (y, m, d, hour = 15, minute = 24) => new Date(y, m - 1, d, hour, minute).toISOString();
const now = new Date(2026, 10, 4, 20).getTime();
const row = (id, role, createdAt, extra = {}) => ({ id, role, content: id, createdAt, ...extra });

for (const [name, date, expected] of [
  ['today', at(2026, 11, 4), '今天 15:24'],
  ['yesterday', at(2026, 11, 3), '昨天 15:24'],
  ['this week', at(2026, 11, 2), '星期一 15:24'],
  ['previous week', at(2026, 10, 31), '2026/10/31 15:24'],
  ['previous year', at(2025, 12, 31), '2025/12/31 15:24'],
]) test(`calendar label: ${name}`, () => assert.equal(label(date, now), expected));

test('yesterday wins across week and year boundaries', () => {
  assert.equal(label(at(2026, 11, 1), new Date(2026, 10, 2, 20).getTime()), '昨天 15:24');
  assert.equal(label(at(2025, 12, 31), new Date(2026, 0, 1, 20).getTime()), '昨天 15:24');
});
test('labels are localized and invalid dates do not render', () => {
  assert.equal(label(at(2026, 11, 4), now, 'en-US'), 'today 15:24');
  assert.equal(label('invalid', now), '');
});
test('only gaps strictly longer than six hours get a label', () => {
  const start = new Date(2026, 10, 4, 0).getTime();
  for (const [gap, show] of [[1, false], [6 * 3600000, false], [6 * 3600000 + 1, true], [(9 * 60 + 5) * 60000, true], [-1, false]]) {
    const date = new Date(start + gap).toISOString();
    const result = breaks([row('previous', 'assistant', new Date(start).toISOString()), row('user', 'user', date)]);
    assert.equal(result.has('user'), true);
    assert.equal(result.get('user'), show ? date : null);
  }
});
test('00:45 to 09:50 displays a date separator', () => {
  const user = row('morning', 'user', at(2026, 11, 5, 9, 50));
  assert.equal(breaks([row('night', 'assistant', at(2026, 11, 5, 0, 45)), user]).get(user.id), user.createdAt);
});
test('compare with immediately preceding message, not the previous user turn', () => {
  const result = breaks([row('old-user', 'user', at(2026, 11, 1)), row('recent-answer', 'assistant', at(2026, 11, 4, 15)), row('new-user', 'user', at(2026, 11, 4, 16))]);
  assert.equal(result.get('new-user'), null);
});
test('no phantom page-head labels; loaded predecessor and attachments work', () => {
  const user = row('image-user', 'user', at(2026, 11, 4), { content: '', attachments: [{ kind: 'image', ref: 'image.png' }] });
  assert.equal(breaks([user]).size, 0);
  assert.equal(breaks([row('old', 'assistant', at(2026, 11, 2)), user]).get(user.id), user.createdAt);
});
test('steering and delegate rows do not get regular-user separators', () => {
  const result = breaks([row('old', 'assistant', at(2026, 11, 2)), row('delegate', 'assistant', at(2026, 11, 4), { parentToolCallId: 'task' }), row('user', 'user', at(2026, 11, 4)), row('steer', 'user', at(2026, 11, 6), { steering: true })]);
  assert.equal(result.get('user'), at(2026, 11, 4));
  assert.equal(result.has('steer'), false);
  assert.equal(result.has('delegate'), false);
});
test('bad timestamps preserve spacing but never invent a date', () => {
  assert.equal(breaks([row('old', 'assistant', 'bad'), row('user', 'user', at(2026, 11, 4))]).get('user'), null);
});

test('actual user row renders its centered date before the bubble and keeps row identity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: 'automatic' }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { AssistantTimeProvider } = await server.ssrLoadModule('/src/features/chat/transcript/AssistantTimeMarker.tsx');
    const { MessageRow } = await server.ssrLoadModule('/src/features/chat/transcript/MessageRow.tsx');
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const previous = row('previous-answer', 'assistant', at(2026, 11, 1), { content: '上一次的处理已完成。需要继续时可以再发消息。' });
    const user = row('new-user', 'user', at(2026, 11, 3), { content: '看看 C 盘，又快满了' });
    const render = (messages, message) => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantTimeProvider, { messages, conversation: true }, h(MessageRow, { message, isRunning: false }))));
    const html = render([previous, user], user);
    assert.match(html, /conversation-time-marker/);
    assert.ok(html.indexOf('昨天 15:24') < html.indexOf('看看 C 盘'));
    assert.equal(html.split('conversation-time-marker').length - 1, 1);
    assert.match(html, /message-row user conversation-user-break/);
    assert.match(html, /data-message-id="new-user"/);
    assert.doesNotMatch(render([user], user), /conversation-time-marker|conversation-user-break/);
    const recent = { ...previous, createdAt: at(2026, 11, 3, 14) };
    assert.doesNotMatch(render([recent, user], user), /conversation-time-marker/);
    assert.match(render([recent, user], user), /conversation-user-break/);
    const css = await readFile(new URL('../src/features/chat/transcript/conversation-time.css', import.meta.url), 'utf8');
    assert.match(css, /margin-top: 32px/);
    assert.match(css, /text-align: center/);
    if (process.env.ASTERDESK_TIME_CAPTURE) {
      const messagesCss = await readFile(new URL('../../../packages/chat-ui/src/messages.css', import.meta.url), 'utf8');
      await writeFile(process.env.ASTERDESK_TIME_CAPTURE, '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>' + messagesCss + '\n' + css + '\n:root{--ds-text-muted:#8b8b8b;--text-sm:13px;--leading-chat:1.7;--appearance-user-bg:#f0e9ff;--appearance-user-fg:#252033;}body{font-family:Segoe UI,Microsoft YaHei,sans-serif;background:white;color:#252525;margin:70px auto;width:780px;font-size:17px}.message-bubble{padding:14px 20px;border-radius:22px;background:#f0e9ff}svg{width:18px;height:18px}.message-meta-actions{display:none}</style><body><p style="line-height:1.8">' + previous.content + '</p><div id="new-turn">' + html + '</div></body></html>');
    }
  } finally { await server.close(); }
});
