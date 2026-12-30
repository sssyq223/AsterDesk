import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { DailyProfile } = await import('../electron/main/services/daily-profile.ts');

test('midnight checks only dated work, catches up in order, and serializes extraction', async () => {
  const days = [], extracted = [], saved = [];
  const host = { async call(method, input) {
    assert.equal(method, 'memory.dailyProfile');
    if (input.action === 'prepare') return days.length ? { day: days[0] } : null;
    saved.push(input.job.day);
    days.shift();
  } };
  const scheduler = new DailyProfile(async (_, job) => { extracted.push(job.day); return []; }, assert.fail, () => {});
  const tick = time => scheduler.tick('assistant', host, time, () => true);
  const midnight = new Date(2026, 11, 29).getTime();
  await tick(midnight - 1);
  assert.deepEqual(extracted, []);
  days.push('2026-12-27', '2026-12-28');
  const pending = tick(midnight);
  assert.equal(tick(midnight), undefined);
  await pending;
  assert.deepEqual(extracted, ['2026-12-27', '2026-12-28']);
  assert.deepEqual(saved, extracted);
  await scheduler.stop();
});

test('shutdown aborts an in-flight extraction before it can write', async () => {
  const started = Promise.withResolvers();
  let writes = 0;
  const host = { async call(_, input) {
    if (input.action === 'prepare') return { day: '2026-12-28' };
    writes++;
  } };
  const scheduler = new DailyProfile(async (_, job, signal) => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return [];
  }, assert.fail, assert.fail);
  const pending = scheduler.tick('assistant', host, 1, () => true);
  await started.promise;
  await scheduler.stop();
  await pending;
  assert.equal(writes, 0);
});

test('repeated model failures are bounded and a new local day retries', async () => {
  const host = { async call(_, input) {
    assert.equal(input.action, 'prepare');
    return { day: '2026-12-28' };
  } };
  let failures = 0;
  const scheduler = new DailyProfile(async () => { throw Error('offline'); }, () => failures++, assert.fail);
  for (const hour of [1, 2, 3, 4]) {
    await scheduler.tick('assistant', host, new Date(2026, 11, 29, hour).getTime(), () => true);
  }
  assert.equal(failures, 3);
  await scheduler.tick('assistant', host, new Date(2026, 11, 30).getTime(), () => true);
  assert.equal(failures, 4);
});
