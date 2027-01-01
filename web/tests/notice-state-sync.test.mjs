import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSavedTombstones, loadNoticeStates, planStateSync, pushRead, pushSaved, sessionIs } from '../src/notice-state-sync.ts';

const notice = (id) => ({ id, source_id: 's', article_no: id, title: id, url: 'https://www.skku.edu/x', posted_on: '2026-11-01', first_seen: null });
const saved = (id) => ({ ...notice(id), first_seen: undefined, saved_at: '2026-11-02T00:00:00Z' });
const read = (entries) => ({ v: 2, entries });
const noRead = read({});

function fakeStates({ reads = [], saved = [] }) {
  const calls = [];
  const rangeCalls = [];
  const readRangeCalls = [];
  const builder = () => {
    let kind;
    const q = { select: (columns) => { kind = columns.includes('read_at') ? 'read' : 'saved'; return q; }, eq: (...a) => { calls.push([kind, ...a]); return q; }, not: () => q, or: (value) => { calls.push([kind, 'or', value]); return q; }, order: (...a) => { calls.push([kind, 'order', ...a]); return q; },
      limit: async () => ({ error: null, data: reads }),
      range: async (from, to) => { (kind === 'saved' ? rangeCalls : readRangeCalls).push([from, to]); return { error: null, data: (kind === 'read' ? reads : saved).slice(from, to + 1) }; } };
    return q;
  };
  return { client: { from: builder }, calls, rangeCalls, readRangeCalls };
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
  const q = { select: () => q, eq: () => q, not: () => q, or: () => q, order: () => q, limit: async () => ({ error: null, data: [] }),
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
  assert.deepEqual(seen.at(-1), ['set_notice_read_v2', { p_notice_id: 'a', p_read: false }]);
});

test('upload stops before sending anything once the account has changed', async () => {
  const seen = [];
  const client = { rpc: async (name, args) => { seen.push([name, args.p_notice_id]); return { error: null }; } };
  const items = Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, read: true }));
  let account = 'a';
  let chunks = 0;
  const guard = () => { chunks++; if (chunks === 2) account = 'b'; return account === 'a'; };
  await assert.rejects(pushRead(client, items, guard), /계정이 바뀌었습니다/);
  assert.equal(seen.length, 10, 'only the first chunk, sent while the account was still the same, goes out');
  const idle = [];
  await assert.rejects(pushSaved({ rpc: async (...a) => idle.push(a) }, [{ id: 'x', saved: true }], () => false), /계정이 바뀌었습니다/);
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

test('a newer server unread version beats a stale positive local read without uploading it, including after restart', () => {
  const remote = { savedIds: new Set(), read: noRead, readVersions: new Map([['s/a', 2]]), readComplete: true };
  const first = planStateSync(remote, [], read({ 's/a': 9999999999999 }), [], { readVersions: new Map([['s/a', 1]]) });
  assert.ok(first.read.entries['s/a'] === undefined || first.read.entries['s/a'] < 0);
  assert.deepEqual(first.uploadRead, []);
  assert.equal(first.nextReadVersions.get('s/a'), 2);
  const again = planStateSync(remote, [], first.read, [], { readVersions: first.nextReadVersions });
  assert.deepEqual(again.uploadRead, []);
  assert.ok(again.read.entries['s/a'] === undefined || again.read.entries['s/a'] < 0);
});

test('queued local changes beat server versions and clocks in both directions', () => {
  for (const wanted of [true, false]) {
    const remote = { savedIds: new Set(), read: read(wanted ? {} : { 's/a': 9999999999999 }), readVersions: new Map([['s/a', 8]]) };
    const plan = planStateSync(remote, [], read({ 's/a': wanted ? 100 : -100 }), [], { pendingRead: new Map([['s/a', wanted]]) });
    assert.equal(plan.read.entries['s/a'] > 0, wanted);
    assert.deepEqual(plan.uploadRead, [{ id: 's/a', read: wanted }]);
    assert.equal(plan.nextReadVersions.has('s/a'), false, 'a protected stale response is not acknowledged');
  }
});

test('unknown versions keep legacy merging, while an incomplete read never changes state or baseline or uploads', () => {
  const remote = { savedIds: new Set(), read: read({ a: 300 }), readVersions: new Map() };
  assert.equal(planStateSync(remote, [], read({ a: -200 }), []).read.entries.a, 300);
  const local = read({ a: 50, b: -60 });
  const plan = planStateSync({ ...remote, readVersions: new Map([['a', 2]]), readComplete: false }, [], local, [],
    { readVersions: new Map([['a', 1]]), pendingRead: new Map([['b', false]]) });
  assert.deepEqual(plan.read, local);
  assert.deepEqual(plan.uploadRead, []);
  assert.deepEqual([...plan.nextReadVersions], [['a', 1]]);
});

test('version decisions happen before the 800 entry bound and evicted unread markers never resurrect', () => {
  const local = read(Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`local/${i}`, 1000 + i])));
  const versions = new Map(Array.from({ length: 1100 }, (_, i) => [`remote/${i}`, 2]));
  // These are tombstones, not 1100 reads competing for the 800 local slots.
  const remote = { savedIds: new Set(), read: noRead, readVersions: versions };
  const plan = planStateSync(remote, [], local, []);
  assert.equal(Object.keys(plan.read.entries).length, 800);
  assert.equal(Object.keys(plan.read.entries).filter((id) => id.startsWith('local/')).length, 800);
  assert.equal(plan.nextReadVersions.size, 1100);
  assert.equal(plan.uploadRead.length, 800);
  const stale = planStateSync(remote, [], read({ 'remote/0': 9000 }), [], { readVersions: plan.nextReadVersions });
  assert.deepEqual(stale.uploadRead, [], 'the same acknowledged server version cannot cause an implicit upload');
});

test('read versions and unread tombstones beyond row 1000 are paged with own-user filters and unique order', async () => {
  const reads = Array.from({ length: 1500 }, (_, i) => ({ notice_id: `s/${i}`, read_at: i === 1200 ? null : '2026-11-03T00:00:00Z', read_rev: i === 1200 ? 2 : null }));
  const { client, calls, readRangeCalls } = fakeStates({ reads });
  const remote = await loadNoticeStates(client, 'u');
  assert.deepEqual(readRangeCalls.slice(0, 2), [[0, 999], [1000, 1999]]);
  assert.equal(remote.readComplete, true);
  assert.equal(remote.readVersions.get('s/1200'), 2);
  assert.equal(remote.read.entries['s/1200'], undefined);
  assert.ok(calls.filter((c) => c[0] === 'read' && c[1] === 'user_id').every((c) => c[2] === 'u'));
  assert.ok(calls.some((c) => c[1] === 'or' && c[2] === 'read_at.not.is.null,read_rev.not.is.null'));
  assert.ok(calls.filter((c) => c[0] === 'read' && c[1] === 'order').every((c) => c[2] === 'notice_id' && c[3].ascending));
  const plan = planStateSync(remote, [], read({ 's/1200': 9999999999999 }), []);
  assert.ok(!plan.uploadRead.some((item) => item.id === 's/1200'));
  assert.equal(plan.read.entries['s/1200'], undefined);
  assert.equal(Object.keys(plan.read.entries).length, 800);
});

test('server removals free slots before bounding; pending operations outside the 800 slots are still uploaded', () => {
  const local = read(Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`local/${i}`, 1000 + i])));
  const remote = { savedIds: new Set(), read: read({ 'remote/keep': 500 }), readVersions: new Map([['local/0', 2]]) };
  const plan = planStateSync(remote, [], local, []);
  assert.equal(Object.keys(plan.read.entries).length, 800);
  assert.equal(plan.read.entries['local/0'], undefined);
  assert.equal(plan.read.entries['remote/keep'], 500);
  const pending = planStateSync(remote, [], local, [], { pendingRead: new Map([['pending/outside', true]]) });
  assert.equal(Object.keys(pending.read.entries).length, 800);
  assert.equal(pending.read.entries['pending/outside'], undefined);
  assert.ok(pending.uploadRead.some((item) => item.id === 'pending/outside' && item.read));
});

test('the page safety cap is explicitly incomplete and never acknowledged as a complete read', async () => {
  const reads = Array.from({ length: 20000 }, (_, i) => ({ notice_id: `s/${i}`, read_at: null, read_rev: 1 }));
  const { client, readRangeCalls } = fakeStates({ reads });
  const remote = await loadNoticeStates(client, 'u');
  assert.equal(readRangeCalls.length, 20);
  assert.equal(remote.readComplete, false);
  const local = read({ 's/0': 100 });
  const plan = planStateSync(remote, [], local, []);
  assert.deepEqual(plan.read, local);
  assert.deepEqual(plan.uploadRead, []);
  assert.equal(plan.nextReadVersions.size, 0);
});

test('only the missing read_rev column falls back to legacy querying; failed later read pages reject', async () => {
  for (const missing of [true, false]) {
    const selected = [];
    const client = { from: () => {
      let columns;
      const q = { select: (value) => { columns = value; selected.push(value); return q; }, eq: () => q, not: () => q, or: () => q, order: () => q,
        range: async (from) => {
          if (columns === 'notice_id' || columns === 'notice_id,saved_rev') return { data: [], error: null };
          if (columns === 'notice_id,read_at') return { data: [{ notice_id: 's/old', read_at: '2026-11-03T00:00:00Z' }], error: null };
          if (missing) return { data: null, error: { code: '42703', message: 'column user_notice_states.read_rev does not exist' } };
          return from === 0 ? { data: Array.from({ length: 1000 }, (_, i) => ({ notice_id: `s/${i}`, read_at: null, read_rev: 1 })), error: null } : { data: null, error: new Error('read page offline') };
        } };
      return q;
    } };
    if (missing) {
      const remote = await loadNoticeStates(client, 'u');
      assert.equal(remote.read.entries['s/old'], Date.parse('2026-11-03T00:00:00Z'));
      assert.equal(remote.readVersions.size, 0);
      assert.equal(remote.readComplete, true);
      assert.ok(selected.includes('notice_id,read_at'));
    } else {
      await assert.rejects(loadNoticeStates(client, 'u'), /read page offline/);
      assert.ok(!selected.includes('notice_id,read_at'));
    }
  }
});

test('read queue and versions stay in the requested account; settling cannot erase a later same-value revision', async () => {
  const { loadReadVersions, storeReadVersions, loadReadQueue, storeReadQueue, settleReadUpload } = await import('../src/notice-state-sync.ts');
  const { localKeyFor, setLocalOwner } = await import('../src/local-scope.ts');
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  try {
    setLocalOwner('b');
    storeReadVersions('a', new Map([['s/1', 2]])); storeReadVersions('b', new Map([['s/1', 9]]));
    storeReadQueue('a', new Map([['s/1', { read: false, rev: 7 }]]));
    settleReadUpload('a', 's/1', 6);
    assert.equal(loadReadQueue('a').get('s/1').rev, 7);
    settleReadUpload('a', 's/1', 7);
    assert.equal(loadReadQueue('a').size, 0);
    assert.equal(loadReadQueue('b').size, 0);
    assert.deepEqual([...loadReadVersions('a')], [['s/1', 2]]);
    assert.deepEqual([...loadReadVersions('b')], [['s/1', 9]]);
    mem.set(localKeyFor('a', 'read-versions'), '{"ok":2,"zero":0,"bad":"3","negative":-1,"large":1e30}');
    assert.deepEqual([...loadReadVersions('a')], [['ok', 2]]);
    mem.set(localKeyFor('a', 'read-queue'), '{"ok":{"read":false,"rev":3},"bad":{"read":true,"rev":"4"},"null":null}');
    assert.deepEqual([...loadReadQueue('a')], [['ok', { read: false, rev: 3 }]]);
    mem.set(localKeyFor('a', 'read-queue'), '{broken'); assert.equal(loadReadQueue('a').size, 0);
  } finally { setLocalOwner(null); delete globalThis.localStorage; }
});

test('an id the tombstone lookup could not check is not removed by the baseline rule either', () => {
  const remote = { savedIds: new Set(), read: noRead };
  const plan = planStateSync(remote, [saved('s/a')], noRead, [notice('s/a')], { baseline: new Set(['s/a']), unchecked: new Set(['s/a']) });
  assert.deepEqual(plan.saved.map((x) => x.id), ['s/a']);
  assert.deepEqual(plan.uploadSaved, []);
});


test('complete version pulls discard expired observations but preserve pending, protected and local reads', () => {
  const observed = new Map([['expired', 4], ['pending', 5], ['protected', 6], ['local', 7], ['server', 8]]);
  const remote = { savedIds: new Set(), read: noRead, readVersions: new Map([['server', 9]]) };
  const options = { readVersions: observed, pendingRead: new Map([['pending', false]]), protectedRead: new Set(['protected']) };
  const plan = planStateSync(remote, [], read({ local: 100 }), [], options);
  assert.equal(plan.nextReadVersions.has('expired'), false);
  for (const id of ['pending', 'protected', 'local', 'server']) assert.equal(plan.nextReadVersions.has(id), true);
  assert.deepEqual(plan.uploadRead, [{ id: 'pending', read: false }]);
  const incomplete = planStateSync({ ...remote, readComplete: false }, [], read({ local: 100 }), [], options);
  assert.deepEqual(incomplete.nextReadVersions, observed, 'partial responses cannot prune observations');
});
