import assert from 'node:assert/strict';
import test from 'node:test';
import { pushSaved } from '../src/notice-state-sync.ts';

const missing = { error: { code: 'PGRST202', message: 'Could not find the function public.set_notice_saved_v2' } };
const make = (handler) => { const calls = []; return { calls, client: { rpc: async (name, args) => { calls.push([name, args.p_notice_id, args.p_saved]); return handler(name, args); } } }; };
const ok = async () => true;

test('user changes use v2; auto-merge saves use the guarded legacy name; auto-merge removals use v2', async () => {
  const { client, calls } = make(() => ({ error: null }));
  await pushSaved(client, [{ id: 'a', saved: true }], ok, 'user');
  await pushSaved(client, [{ id: 'b', saved: true }], ok, 'sync');
  await pushSaved(client, [{ id: 'c', saved: false }], ok, 'sync');
  assert.deepEqual(calls, [['set_notice_saved_v2', 'a', true], ['set_notice_saved', 'b', true], ['set_notice_saved_v2', 'c', false]]);
});

test('a server without v2 falls back to the legacy name, and is asked again after the recheck delay', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { client, calls } = make((name) => (name === 'set_notice_saved_v2' ? missing : { error: null }));
  assert.equal(await pushSaved(client, [{ id: 'a', saved: true }], ok), true);
  assert.equal(await pushSaved(client, [{ id: 'b', saved: true }], ok), true);   // 지금은 v2를 다시 묻지 않는다
  assert.deepEqual(calls.map((call) => call[0]), ['set_notice_saved_v2', 'set_notice_saved', 'set_notice_saved']);
  t.mock.timers.tick(31_000);
  await pushSaved(client, [{ id: 'c', saved: true }], ok);
  assert.equal(calls.at(-2)[0], 'set_notice_saved_v2');
});

test('the fallback does not write to another account after the account changed during the v2 request', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 9_000_000 });
  let switched = false;
  const { client, calls } = make((name) => { if (name === 'set_notice_saved_v2') { switched = true; return missing; } return { error: null }; });
  const guard = async () => !switched;
  assert.equal(await pushSaved(client, [{ id: 'a', saved: true }], guard), false, 'the item is reported as not uploaded');
  assert.deepEqual(calls.map((call) => call[0]), ['set_notice_saved_v2']);
});
