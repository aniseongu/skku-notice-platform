import assert from 'node:assert/strict';
import test from 'node:test';
import { warmIfCurrent, retryFeed } from '../src/load-recovery.ts';

test('admin warmup handles a prevented Vite preload error, offline import and cache failure', async () => {
  for (const load of [async () => undefined, async () => { throw Error('offline'); },
    async () => ({ warmAdmin: async () => { throw Error('cache'); } })]) {
    await warmIfCurrent(load, () => true, {}, 'a');
  }
});

test('a late import cannot warm another account and the next visit can succeed', async () => {
  let active = true;
  const calls = [];
  const load = async () => ({ warmAdmin: async (_, id) => calls.push(id) });
  const pending = warmIfCurrent(load, () => active, {}, 'a');
  active = false;
  await pending;
  await warmIfCurrent(load, () => true, {}, 'b');
  assert.deepEqual(calls, ['b']);
});

test('one transient feed failure recovers, repeated failure still surfaces', async () => {
  let calls = 0;
  const read = async () => { if (++calls !== 2) throw Error('unavailable'); return 'feed'; };
  assert.equal(await retryFeed(read, () => true, 0), 'feed');
  await assert.rejects(retryFeed(read, () => true, 0), /unavailable/);
  assert.equal(calls, 4);
});

test('account change or newer refresh during backoff cancels the retry', async () => {
  let calls = 0, current = true;
  const pending = retryFeed(async () => { calls++; throw Error('offline'); }, () => current, 5);
  await Promise.resolve();
  current = false;
  await assert.rejects(pending, /offline/);
  assert.equal(calls, 1);
});
