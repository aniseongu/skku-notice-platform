import assert from 'node:assert/strict';
import test from 'node:test';
import { loadServerUnread, loadSavedTombstones, loadNoticeStates, planStateSync, pushRead, pushSaved, sessionIs } from '../src/notice-state-sync.ts';

const notice = (id) => ({ id, source_id: 's', article_no: id, title: id, url: 'https://www.skku.edu/x', posted_on: '2026-11-01', first_seen: null });
const saved = (id) => ({ ...notice(id), first_seen: undefined, saved_at: '2026-11-02T00:00:00Z' });
const read = (entries) => ({ v: 2, entries });
const noRead = read({});

function fakeStates({ reads = [], saved = [] }) {
  const calls = [];
  const rangeCalls = [];
  const builder = (kind) => {
    const q = { select: () => q, eq: (...a) => { calls.push([kind, ...a]); return q; }, not: () => q, order: () => q,
      limit: async () => ({ error: null, data: reads }),
      range: async (from, to) => { rangeCalls.push([from, to]); return { error: null, data: saved.slice(from, to + 1) }; } };
    return q;
  };
  let n = 0;
  return { client: { from: () => builder(n++ === 0 ? 'read' : 'saved') }, calls, rangeCalls };
}

test('loads only own saved and read rows into state', async () => {
  const { client, calls } = fakeStates({
    reads: [{ notice_id: 's/2', read_at: '2026-11-03T00:00:00Z' }],
    saved: [{ notice_id: 's/1' }] });
  const state = await loadNoticeStates(client, 'user-a');
  assert.ok(calls.every((c) => c[1] === 'user_id' ? c[2] === 'user-a' : true));
  assert.deepEqual([...state.savedIds], ['s/1']);
  assert.equal(state.savedComplete, true);
  assert.equal(state.read.entries['s/2'], Date.parse('2026-11-03T00:00:00Z'));
});

test('saved rows are read in pages so saves beyond 1000 rows are not lost', async () => {
  const saved = Array.from({ length: 1500 }, (_, i) => ({ notice_id: `s/${i}` }));
  const { client, rangeCalls } = fakeStates({ saved });
  const state = await loadNoticeStates(client, 'user-a');
  assert.equal(state.savedIds.size, 1500);
  assert.deepEqual(rangeCalls.slice(0, 2), [[0, 999], [1000, 1999]]);
});

test('a failed saved query rejects instead of looking like an empty server', async () => {
  const q = { select: () => q, eq: () => q, not: () => q, order: () => q, limit: async () => ({ error: null, data: [] }),
    range: async () => ({ error: new Error('boom'), data: null }) };
  await assert.rejects(loadNoticeStates({ from: () => q }, 'u'), /boom/);
});

test('an incomplete saved query never deletes local saves and keeps the old baseline', () => {
  const plan = planStateSync({ savedIds: new Set(['s/x']), read: noRead, savedComplete: false }, [saved('s/old')], noRead, [notice('s/old')], { baseline: new Set(['s/old']) });
  assert.deepEqual(plan.saved.map((x) => x.id), ['s/old']);
  assert.ok(plan.nextBaseline.has('s/old') && plan.nextBaseline.has('s/x'));
});

test('a pending local delete wins over the server value and is uploaded again', () => {
  const plan = planStateSync({ savedIds: new Set(['s/a']), read: noRead }, [saved('s/a')], noRead, [notice('s/a')], { baseline: new Set(['s/a']), pending: new Map([['s/a', false]]) });
  assert.deepEqual(plan.saved, []);
  assert.deepEqual(plan.uploadSaved, [{ id: 's/a', saved: false }]);
  // 서버에만 있고 이 기기가 지운 저장은 다시 가져오지 않는다
  const plan2 = planStateSync({ savedIds: new Set(['s/b']), read: noRead }, [], noRead, [notice('s/b')], { pending: new Map([['s/b', false]]) });
  assert.deepEqual(plan2.saved, []);
});

test('a pending local save is kept and uploaded even if the baseline says it was removed elsewhere', () => {
  const plan = planStateSync({ savedIds: new Set(), read: noRead }, [saved('s/c')], noRead, [notice('s/c')], { baseline: new Set(['s/c']), pending: new Map([['s/c', true]]) });
  assert.deepEqual(plan.saved.map((x) => x.id), ['s/c']);
  assert.deepEqual(plan.uploadSaved, [{ id: 's/c', saved: true }]);
});

test('plan imports remote saves that are visible and uploads explicit local changes', () => {
  const remote = { savedIds: new Set(['s/1', 's/gone']), read: read({ 's/r': 500 }) };
  const plan = planStateSync(remote, [saved('s/local')], read({ 's/new': 900, 's/base': 0, 's/r': 500, 's/off': -700 }),
    [notice('s/1'), notice('s/local')]);
  assert.deepEqual(plan.saved.map((x) => x.id).sort(), ['s/1', 's/local']);
  assert.deepEqual(plan.uploadSaved, [{ id: 's/local', saved: true }]);
  assert.deepEqual(plan.uploadRead, [{ id: 's/new', read: true }]);
});

test('newer local unread operation is uploaded when the server says read', () => {
  const plan = planStateSync({ savedIds: new Set(), read: read({ 's/a': 100 }) }, [], read({ 's/a': -200 }), []);
  assert.deepEqual(plan.uploadRead, [{ id: 's/a', read: false }]);
  assert.equal(plan.read.entries['s/a'], -200);
});

test('a newer remote read wins over an older local unread and is not uploaded', () => {
  const plan = planStateSync({ savedIds: new Set(), read: read({ 's/a': 300 }) }, [], read({ 's/a': -200 }), []);
  assert.deepEqual(plan.uploadRead, []);
  assert.equal(plan.read.entries['s/a'], 300);
});

test('push reports partial failure instead of hiding it', async () => {
  const seen = [];
  const client = { rpc: async (name, args) => { seen.push([name, args]); return { error: args.p_notice_id === 'bad' ? new Error('x') : null }; } };
  assert.equal(await pushSaved(client, [{ id: 'a', saved: true }, { id: 'bad', saved: true }], () => true), false);
  assert.equal(await pushRead(client, [{ id: 'a', read: false }], () => true), true);
  assert.deepEqual(seen.at(-1), ['set_notice_read', { p_notice_id: 'a', p_read: false }]);
});

test('upload stops before sending anything once the account has changed', async () => {
  const seen = [];
  const client = { rpc: async (name, args) => { seen.push([name, args.p_notice_id]); return { error: null }; } };
  const items = Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, read: true }));
  let account = 'a';
  let chunks = 0;
  const guard = () => { chunks++; if (chunks === 2) account = 'b'; return account === 'a'; };
  await assert.rejects(pushRead(client, items, guard), /계정이 바뀌었어요/);
  assert.equal(seen.length, 10, 'only the first chunk, sent while the account was still the same, goes out');
  const idle = [];
  await assert.rejects(pushSaved({ rpc: async (...a) => idle.push(a) }, [{ id: 'x', saved: true }], () => false), /계정이 바뀌었어요/);
  assert.equal(idle.length, 0);
});

test('session check compares the live session user and treats a missing session as different', async () => {
  const withUser = (id) => ({ auth: { getSession: async () => ({ data: { session: id ? { user: { id } } : null } }) } });
  assert.equal(await sessionIs(withUser('a'), 'a'), true);
  assert.equal(await sessionIs(withUser('b'), 'a'), false);
  assert.equal(await sessionIs(withUser(null), 'a'), false);
});

test('a local save that was on the server at the last sync and is now gone was removed on another device: drop it, never re-upload', () => {
  const plan = planStateSync({ savedIds: new Set(), read: noRead }, [saved('s/old')], noRead, [notice('s/old')], { baseline: new Set(['s/old']) });
  assert.deepEqual(plan.saved, []);
  assert.deepEqual(plan.uploadSaved, []);
});

test('a local save missing from the baseline is a new save on this device and is uploaded', () => {
  const plan = planStateSync({ savedIds: new Set(['s/a']), read: noRead }, [saved('s/a'), saved('s/new')], noRead, [notice('s/a'), notice('s/new')], { baseline: new Set(['s/a']) });
  assert.deepEqual(plan.saved.map((x) => x.id).sort(), ['s/a', 's/new']);
  assert.deepEqual(plan.uploadSaved, [{ id: 's/new', saved: true }]);
  assert.deepEqual([...plan.nextBaseline], ['s/a']);
});

test('without a baseline (first sync after upgrade) nothing is deleted and local saves are uploaded', () => {
  for (const baseline of [undefined, null]) {
    const plan = planStateSync({ savedIds: new Set(), read: noRead }, [saved('s/old')], noRead, [notice('s/old')], { baseline });
    assert.deepEqual(plan.saved.map((x) => x.id), ['s/old']);
    assert.deepEqual(plan.uploadSaved, [{ id: 's/old', saved: true }]);
  }
});

test('a save touched on this device is respected even if the baseline had it', () => {
  const plan = planStateSync({ savedIds: new Set(), read: noRead }, [saved('s/again')], noRead, [notice('s/again')],
    { baseline: new Set(['s/again']), touched: new Set(['s/again']) });
  assert.deepEqual(plan.saved.map((x) => x.id), ['s/again']);
  assert.deepEqual(plan.uploadSaved, [{ id: 's/again', saved: true }]);
});

test('baseline and pending queue are scoped per account, fixed to the requested user, and survive bad data', async () => {
  const { loadSavedBaseline, storeSavedBaseline, loadSavedQueue, storeSavedQueue } = await import('../src/notice-state-sync.ts');
  const { setLocalOwner, localKeyFor } = await import('../src/local-scope.ts');
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  setLocalOwner('b');   // 현재 소유자가 b여도 a를 지정하면 a의 키에 쓴다
  assert.equal(loadSavedBaseline('a'), null);
  storeSavedBaseline('a', ['s/1']);
  assert.deepEqual([...loadSavedBaseline('a')], ['s/1']);
  assert.equal(loadSavedBaseline('b'), null);
  storeSavedQueue('a', new Map([['s/2', { saved: false, rev: 3 }]]));
  assert.deepEqual([...loadSavedQueue('a')], [['s/2', { saved: false, rev: 3 }]]);
  assert.equal(loadSavedQueue('b').size, 0);
  storeSavedQueue('a', new Map());
  assert.equal(loadSavedQueue('a').size, 0);
  mem.set(localKeyFor('a', 'saved-baseline'), '{bad'); assert.equal(loadSavedBaseline('a'), null);
  mem.set(localKeyFor('a', 'saved-queue'), '[1]'); assert.equal(loadSavedQueue('a').size, 0);
  mem.set(localKeyFor('a', 'saved-queue'), '{"s/1":true}'); assert.deepEqual([...loadSavedQueue('a')], [['s/1', { saved: true, rev: 0 }]]);
  setLocalOwner(null); delete globalThis.localStorage;
});

test('settling an upload writes to the requested account only and only for the matching revision', async () => {
  const { settleSavedUpload, loadSavedBaseline, storeSavedBaseline, loadSavedQueue, storeSavedQueue } = await import('../src/notice-state-sync.ts');
  const { setLocalOwner } = await import('../src/local-scope.ts');
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  setLocalOwner('b');   // 늦은 응답이 도착했을 때 현재 계정은 b
  storeSavedBaseline('a', ['s/1', 's/2']); storeSavedBaseline('b', ['s/9']);
  storeSavedQueue('a', new Map([['s/1', { saved: false, rev: 4 }], ['s/3', { saved: true, rev: 7 }], ['s/4', { saved: false, rev: 8 }]]));
  // s/3은 같은 값(false→true→false)이어도 rev가 달라 남고, s/4는 rev가 같아 지워진다
  const settled = settleSavedUpload('a', [{ id: 's/1', saved: false, rev: 4 }, { id: 's/3', saved: false, rev: 6 }, { id: 's/4', saved: false, rev: 8 }]);
  assert.deepEqual([...settled].sort(), ['s/1', 's/4']);
  assert.deepEqual([...loadSavedQueue('a')], [['s/3', { saved: true, rev: 7 }]]);
  assert.deepEqual([...loadSavedBaseline('a')], ['s/2']);
  assert.deepEqual([...loadSavedBaseline('b')], ['s/9']);
  setLocalOwner(null); delete globalThis.localStorage;
});

test('a complete server read that matches the queued intent retires only unchanged entries', async () => {
  const { retireConfirmedQueue, loadSavedQueue, storeSavedQueue } = await import('../src/notice-state-sync.ts');
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const snap = new Map([['s/1', { saved: false, rev: 1 }], ['s/2', { saved: true, rev: 2 }], ['s/3', { saved: false, rev: 3 }]]);
  storeSavedQueue('a', new Map([['s/1', { saved: false, rev: 1 }], ['s/2', { saved: true, rev: 99 }], ['s/3', { saved: false, rev: 3 }]]));
  const retired = retireConfirmedQueue('a', snap, { savedIds: new Set(['s/3']), read: { v: 2, entries: {} }, savedComplete: true });
  assert.deepEqual([...retired], ['s/1']);   // s/2는 조회 중 바뀌었고, s/3은 서버 값이 의도와 다르다
  assert.equal(retireConfirmedQueue('a', snap, { savedIds: new Set(), read: { v: 2, entries: {} }, savedComplete: false }).size, 0);
  delete globalThis.localStorage;
});

test('tombstones: a local-only save with an is_saved=false server row is dropped even without a baseline; rows that never existed are uploaded', () => {
  const remote = { savedIds: new Set(), read: noRead };
  const plan = planStateSync(remote, [saved('s/old'), saved('s/new'), saved('s/mine'), saved('s/queued')], noRead,
    [notice('s/old'), notice('s/new'), notice('s/mine'), notice('s/queued')],
    { baseline: null, tombstones: new Set(['s/old', 's/mine', 's/queued']), touched: new Set(['s/mine']), pending: new Map([['s/queued', true]]) });
  assert.deepEqual(plan.saved.map((x) => x.id).sort(), ['s/mine', 's/new', 's/queued']);
  assert.deepEqual(plan.uploadSaved.map((x) => x.id).sort(), ['s/mine', 's/new', 's/queued']);
  const failed = planStateSync(remote, [saved('s/old')], noRead, [notice('s/old')], { baseline: null, unchecked: new Set(['s/old']) });
  assert.deepEqual(failed.uploadSaved, [], 'a lookup that could not check the id holds it back');
  assert.deepEqual(failed.saved.map((x) => x.id), ['s/old']);
  const queued = planStateSync(remote, [saved('s/q')], noRead, [notice('s/q')], { baseline: null, unchecked: new Set(['s/q']), pending: new Map([['s/q', true]]) });
  assert.deepEqual(queued.uploadSaved, [{ id: 's/q', saved: true }], 'queued changes are never held back');
});

test('loadSavedTombstones asks in chunks, keeps what succeeded chunks found and marks only failed chunks unchecked', async () => {
  const asked = [];
  const client = (failSecond) => ({ from: () => { const q = { select: () => q, eq: (c, v) => { q[c] = v; return q; }, in: async (_c, ids) => { asked.push([q.is_saved, ids.length]); return failSecond && ids.length === 50 ? { data: null, error: new Error('x') } : { data: ids.slice(0, 1).map((id) => ({ notice_id: id })), error: null }; } }; return q; } });
  const ids = Array.from({ length: 150 }, (_, i) => `s/${i}`);
  const ok = await loadSavedTombstones(client(false), 'u', ids);
  assert.deepEqual(asked, [[false, 100], [false, 50]]);
  assert.deepEqual([...ok.found].sort(), ['s/0', 's/100']);
  assert.equal(ok.unchecked.size, 0);
  const partial = await loadSavedTombstones(client(true), 'u', ids);
  assert.deepEqual([...partial.found], ['s/0']);
  assert.equal(partial.unchecked.size, 50);
  assert.ok(partial.unchecked.has('s/149') && !partial.unchecked.has('s/0'));
});

test('plan: an unread mark made elsewhere turns the local read negative without uploading; unchecked ids are held back from upload', () => {
  const remote = { savedIds: new Set(), read: noRead };
  const reset = { unread: new Map([['s/a', 99_000]]), unchecked: new Set(['s/b']), baseline: new Map([['s/a', 500]]) };
  const plan = planStateSync(remote, [], read({ 's/a': 500, 's/b': 600 }), [], { readReset: reset });
  assert.ok(plan.read.entries['s/a'] < 0);
  assert.deepEqual(plan.uploadRead, []);   // s/a는 따르고, s/b는 확인하지 못해 보류
  assert.equal(plan.nextReadBaseline.has('s/a'), false);
});

test('loadServerUnread chunks by 100, reports failed chunks as unchecked and skips the query without ids', async () => {
  const calls = [];
  const client = (failSecond) => ({ from: () => { const q = { select: () => q, eq: () => q, is: () => q, in: async (_c, ids) => { calls.push(ids.length); return failSecond && ids.length === 20 ? { data: null, error: new Error('x') } : { data: [{ notice_id: ids[0], updated_at: '2026-12-12T00:00:00.000Z' }], error: null }; } }; return q; } });
  assert.equal((await loadServerUnread(client(false), 'u', [])).unread.size, 0);
  assert.deepEqual(calls, []);
  const ids = Array.from({ length: 120 }, (_, i) => `s/${i}`);
  const res = await loadServerUnread(client(true), 'u', ids);
  assert.deepEqual(calls, [100, 20]);
  assert.deepEqual([...res.unread.keys()], ['s/0']);
  assert.equal(res.unchecked.size, 20);
});
