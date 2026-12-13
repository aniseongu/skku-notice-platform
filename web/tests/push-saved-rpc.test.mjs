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

test('a server without v2: removals fall back to the legacy name, positive changes are kept for a retry', async () => {
  let v2Exists = false;
  const { client, calls } = make((name) => (name === 'set_notice_saved_v2' && !v2Exists ? missing : { error: null }));
  assert.equal(await pushSaved(client, [{ id: 'gone', saved: false }], ok), true);   // 해제는 옛 이름도 그대로 적용한다
  assert.equal(await pushSaved(client, [{ id: 'keep', saved: true }], ok), false, 'the save is reported as not uploaded so the queue keeps it');
  v2Exists = true;
  assert.equal(await pushSaved(client, [{ id: 'keep', saved: true }], ok), true);
  assert.deepEqual(calls.map((call) => call.slice(0, 2).join(':')), ['set_notice_saved_v2:gone', 'set_notice_saved:gone', 'set_notice_saved_v2:keep', 'set_notice_saved_v2:keep']);
});

test('the fallback does not write to another account after the account changed during the v2 request', async () => {
  let switched = false;
  const { client, calls } = make((name) => { if (name === 'set_notice_saved_v2') { switched = true; return missing; } return { error: null }; });
  const guard = async () => !switched;
  assert.equal(await pushSaved(client, [{ id: 'a', saved: false }], guard), false, 'the item is reported as not uploaded');
  assert.deepEqual(calls.map((call) => call[0]), ['set_notice_saved_v2']);
});

test('read uploads use v2 and report the applied version; a skipped replay reports null', async () => {
  const { pushRead } = await import('../src/notice-state-sync.ts');
  const results = [];
  const args = [];
  const client = { rpc: async (name, a) => { args.push([name, a]); return { data: a.p_notice_id === 'stale' ? null : 7, error: null }; } };
  assert.equal(await pushRead(client, [{ id: 'fresh', read: true, expectedRev: 6 }, { id: 'stale', read: true, expectedRev: 1 }], ok, (id, rev) => results.push([id, rev])), true);
  assert.deepEqual(results, [['fresh', 7], ['stale', null]]);
  assert.deepEqual(args[0], ['set_notice_read_v2', { p_notice_id: 'fresh', p_read: true, p_expected_rev: 6 }]);
});

test('saves pass the intent time only for user saves of a plausible time; the legacy fallback never gets the extra argument', async () => {
  const noV2 = { error: { code: 'PGRST202', message: 'Could not find the function' } };
  const seen = [];
  const client = { rpc: async (name, a) => { seen.push([name, a]); return name.endsWith('_v2') ? noV2 : { error: null }; } };
  await pushSaved(client, [{ id: 'a', saved: true, intentAt: Date.now() - 1000 }], ok, 'user');
  assert.equal(typeof seen[0][1].p_intent_at, 'string');
  assert.equal(seen.length, 1, 'a positive change is not sent to the legacy name');
  const second = [];
  const c2 = { rpc: async (name, a) => { second.push([name, a]); return { error: null }; } };
  await pushSaved(c2, [{ id: 'b', saved: true, intentAt: 5 }, { id: 'c', saved: false, intentAt: Date.now() }, { id: 'd', saved: true, intentAt: Date.now() + 9e9 }], ok, 'user');
  assert.equal(second[0][1].p_intent_at, undefined, 'a tiny rev is not a time');
  assert.equal(second[1][1].p_intent_at, undefined, 'removals never carry it');
  assert.ok(Date.parse(second[2][1].p_intent_at) <= Date.now(), 'future values are clamped');
});
