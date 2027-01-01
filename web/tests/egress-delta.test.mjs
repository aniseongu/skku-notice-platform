import assert from 'node:assert/strict';
import test from 'node:test';
import { syncDelta, deltaSource, clearMineCache, DELTA_FULL_MS, DELTA_OVERLAP_MS } from '../src/delta-sync.ts';
import { backfillDelay, startBackfillPoll, clearAccountQueries } from '../src/account-queries.ts';
import { loadMyJudgments } from '../src/my-notices.ts';
import { loadGraduationStatuses, listStatus, parseGraduationSummary } from '../src/graduation-assessment.ts';
import { loadPublicFeed } from '../src/platform-data.ts';
import { mergeTombstones } from '../src/ai-tombstones.ts';

const mem = () => { const m = new Map(); return { m, get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); }, del: async (k) => { m.delete(k); } }; };
const row = (id, updatedAt, value = id) => ({ id, updatedAt, value });

test('delta sync: full first, then only rows after cursor minus overlap, merged by id', async () => {
  const calls = [];
  const fetchRows = async (since) => { calls.push(since); return since === null ? [row('a', '2026-12-17T01:00:00Z', 1), row('b', '2026-12-17T01:05:00Z', 2)] : [row('b', '2026-12-17T01:05:00Z', 22), row('c', '2026-12-17T01:09:00Z', 3)]; };
  const t0 = Date.parse('2026-12-17T01:10:00Z');
  const first = await syncDelta(null, fetchRows, t0);
  const second = await syncDelta(first, fetchRows, t0 + 60_000);
  assert.deepEqual(calls, [null, new Date(Date.parse('2026-12-17T01:05:00Z') - DELTA_OVERLAP_MS).toISOString()]);
  assert.deepEqual([...second.rows], [['a', 1], ['b', 22], ['c', 3]], 'overlapping row b is not duplicated');
  assert.equal(second.cursor, '2026-12-17T01:09:00Z');
});

test('delta sync: removal rows, 24h and clock-back force a full resync', async () => {
  const calls = [];
  const fetchRows = async (since) => { calls.push(since); return since === null ? [row('a', '2026-12-17T01:00:00Z', 1)] : [row('a', '2026-12-17T01:01:00Z', null)]; };
  const t0 = 1_000_000_000_000;
  const s1 = await syncDelta(null, fetchRows, t0);
  const s2 = await syncDelta(s1, fetchRows, t0 + 1000);
  assert.equal(s2.rows.size, 0);
  await syncDelta(s2, fetchRows, t0 + DELTA_FULL_MS + 1);
  await syncDelta(s2, fetchRows, t0 - 5);
  assert.deepEqual(calls.map((c) => c === null), [true, false, true, true]);
});

test('delta source: corrupt cache means full resync, late response after clear is not stored', async () => {
  const store = mem();
  const src = deltaSource('t-corrupt', store);
  store.m.set('mine-cache:v1:t-corrupt:u1', { version: 1, rows: 'garbage', cursor: null, fullAt: 1 });
  const calls = [];
  const rows = await src.load('u1', async (since) => { calls.push(since); return [row('a', '2026-12-17T01:00:00Z', 1)]; });
  assert.equal(calls[0], null); assert.equal(rows.size, 1);
  // account cleared while a response is in flight: nothing is written back
  let release;
  const pending = src.load('u2', () => new Promise((r) => { release = () => r([row('x', null, 9)]); }));
  await new Promise((r) => setTimeout(r, 5));
  await clearMineCache('u2', store);
  release(); await pending;
  assert.equal(store.m.has('mine-cache:v1:t-corrupt:u2'), false);
});

test('judgments: second load asks only for changes since the cursor (not the whole table)', async () => {
  await clearAccountQueries('jd-user');
  const asked = [];
  const data = [{ notice_id: 'n1', verdict: 'relevant', reason: '맞습니다', model: 'm', deadline: null, deadline_kind: null, updated_at: '2026-12-17T01:00:00+00:00' }];
  const client = { from: () => { const q = {}; const c = { select: () => c, eq: () => c, gt: (k, v) => { q.gt = v; return c; }, order: () => c,
    range: async () => { asked.push(q.gt ?? null); return { data: q.gt ? [] : data, error: null }; } }; return c; } };
  const a = await loadMyJudgments(client, 'jd-user');
  const b = await loadMyJudgments(client, 'jd-user', true);
  assert.equal(a.size, 1); assert.equal(b.size, 1, 'cached row survives an empty delta');
  assert.equal(asked[0], null); assert.ok(asked[1] && asked[1] < '2026-12-17T01:00:00.000Z', 'delta uses cursor minus overlap');
});

test('staleTime dedupes repeated loads within 30s', async () => {
  await clearAccountQueries('jd-user2');
  let n = 0;
  const client = { from: () => { const c = { select: () => c, eq: () => c, gt: () => c, order: () => c, range: async () => { n += 1; return { data: [], error: null }; } }; return c; } };
  await Promise.all([loadMyJudgments(client, 'jd-user2'), loadMyJudgments(client, 'jd-user2')]);
  await loadMyJudgments(client, 'jd-user2');
  assert.equal(n, 1);
});

test('backfill delay grows 1,2,4,8,10,10 minutes', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => backfillDelay(n) / 60_000), [1, 2, 4, 8, 10, 10]);
});

test('backfill poll: same count keeps its interval until 20 minutes, then stops; refetch re-reads once', async () => {
  await clearAccountQueries('bp-user');
  let clock = 0, loads = 0, decreases = 0;
  const seen = [];
  const poll = startBackfillPoll({ userId: 'bp-user', now: () => clock, load: async () => { loads += 1; return loads >= 3 ? 4 : 5; }, onCount: (c) => seen.push(c), onDecrease: () => { decreases += 1; } });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [5]);
  poll.refetch(); await new Promise((r) => setTimeout(r, 30));
  poll.refetch(); await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [5, 5, 4]); assert.equal(decreases, 1, 'only the drop triggers a changes fetch');
  poll.stop();
  poll.refetch(); await new Promise((r) => setTimeout(r, 30));
  assert.equal(loads, 3, 'after stop nothing is read');
});

test('tombstones: delete wins only when later than the row; recreated rows win', () => {
  const rows = [{ id: 'a', updatedAt: '2026-12-17T01:00:00Z', value: 1 }, { id: 'b', updatedAt: '2026-12-17T03:00:00Z', value: 2 }];
  const merged = mergeTombstones(rows, [{ id: 'a', at: '2026-12-17T02:00:00Z' }, { id: 'b', at: '2026-12-17T02:00:00Z' }, { id: 'c', at: '2026-12-17T02:30:00Z' }]);
  const by = Object.fromEntries(merged.map((r) => [r.id, r]));
  assert.equal(by.a.value, null); assert.equal(by.b.value, 2); assert.equal(by.c.value, null);
});

test('delta sync: no cursor yet (empty list) means a full fetch again, not a device-clock window', async () => {
  const calls = [];
  const fetchRows = async (since) => { calls.push(since); return []; };
  const first = await syncDelta(null, fetchRows, 1_000_000);
  await syncDelta(first, fetchRows, 1_001_000);
  assert.deepEqual(calls, [null, null]);
});

test('graduation list: server summary matches the client display status on edge cases', () => {
  const cases = [
    { status: 'LIKELY' }, { status: 'NOT_ELIGIBLE', checks: [{ result: 'fail' }] },
    { status: 'CONDITIONAL', checks: [{ result: 'pass' }, { result: 'pass' }] },
    { status: 'CONDITIONAL', checks: [{ result: 'pass' }, { result: 'unknown' }] },
    { status: 'CONDITIONAL', checks: [] }, { status: 'CONDITIONAL' }, { status: 'BOGUS' }, {}, null,
  ];
  assert.deepEqual(cases.map(listStatus), ['LIKELY', 'NOT_ELIGIBLE', 'LIKELY', 'NEEDS_REVIEW', 'NEEDS_REVIEW', 'NEEDS_REVIEW', null, null, null]);
  assert.equal(parseGraduationSummary({ ready: false, dept: 'LIKELY' }), null);
  assert.deepEqual(parseGraduationSummary({ ready: true, dept: 'LIKELY', p3: null, has_facts: true, start_date: '2026-07-01', end_date: 'x', duration_days: 60 }),
    { dept: 'LIKELY', p3: null, period: { start: '2026-07-01', end: null, days: 60 } });
});

test('graduation statuses use the compact rpc (no facts/department json)', async () => {
  await clearAccountQueries('gr-user');
  const calls = [];
  const client = { rpc: (name, args) => { calls.push([name, args]); const c = { order: () => c, range: async () => ({ data: [{ notice_id: 'g1', ready: true, dept: 'LIKELY', p3: 'NOT_ELIGIBLE', has_facts: false, updated_at: '2026-12-17T01:00:00+00:00' }], error: null }) }; return c; },
    from: () => { throw new Error('must not read the wide table'); } };
  const map = await loadGraduationStatuses(client, 'gr-user');
  assert.deepEqual(map.get('g1'), { dept: 'LIKELY', p3: 'NOT_ELIGIBLE' });
  assert.deepEqual(calls[0], ['my_graduation_statuses', { p_since: null }]);
});

test('feed memo: unchanged notice signature skips the notice query for 15 minutes; any signature change re-reads', async () => {
  let noticeReads = 0, sigCalls = 0, sig = { total: 1, latest: '2026-12-17T01:00:00Z' };
  const sources = [{ id: 's', name: 'S', url: 'u', last_success_at: '2026-12-17T01:00:00Z', external: false }];
  const client = { rpc: async () => { sigCalls += 1; return { data: [sig], error: null }; },
    from: (t) => { const c = { select: () => c, order: () => (t === 'platform_sources' ? Promise.resolve({ data: sources, error: null }) : c), range: async () => { noticeReads += 1; return { data: [{ id: 'n' }], error: null }; } }; return c; } };
  const memo = { value: null }, t0 = 1_000_000;
  await loadPublicFeed(client, memo, t0);
  const again = await loadPublicFeed(client, memo, t0 + 5 * 60_000);
  assert.equal(noticeReads, 1); assert.equal(again.notices.length, 1);
  // 수집이 모든 출처에 같은 시각을 찍어도(출처 서명으로는 못 잡는 변경) 공지 표의 변경은 서명에 나타난다
  sig = { total: 1, latest: '2026-12-17T01:07:00Z' };
  await loadPublicFeed(client, memo, t0 + 6 * 60_000);
  assert.equal(noticeReads, 2, 'a notice-table change re-reads');
  sig = { total: 0, latest: '2026-12-17T01:07:00Z' };
  await loadPublicFeed(client, memo, t0 + 7 * 60_000);
  assert.equal(noticeReads, 3, 'a deletion (count change) re-reads');
  await loadPublicFeed(client, memo, t0 + 7 * 60_000 + 16 * 60_000);
  assert.equal(noticeReads, 4, 'memo expires after 15 minutes');
  const failing = { ...client, rpc: async () => ({ data: null, error: { message: 'missing' } }) };
  const m2 = { value: null };
  await loadPublicFeed(failing, m2, t0); await loadPublicFeed(failing, m2, t0 + 1000);
  assert.equal(noticeReads, 6, 'no signature (function missing) means no reuse');
});

test('judgments: full fetch pages by notice_id only; delta pages by updated_at; a tombstone removes the cached row', async () => {
  await clearAccountQueries('tb-user');
  const orders = [];
  const row = { notice_id: 'n1', verdict: 'relevant', reason: '맞습니다', model: 'm', deadline: null, deadline_kind: null, updated_at: '2026-12-17T01:00:00+00:00' };
  const client = { from: (table) => { const q = { table, orders: [], gt: null }; const c = { select: () => c, eq: () => c, gt: (k, v) => { q.gt = [k, v]; return c; }, order: (k) => { q.orders.push(k); return c; },
    range: async () => { orders.push([table, q.gt ? 'delta' : 'full', ...q.orders]);
      if (table === 'user_notice_ai_tombstones') return { data: [{ notice_id: 'n1', deleted_at: '2026-12-17T02:00:00+00:00' }], error: null };
      return { data: q.gt ? [] : [row], error: null }; } }; return c; } };
  const first = await loadMyJudgments(client, 'tb-user');
  assert.equal(first.size, 1);
  const second = await loadMyJudgments(client, 'tb-user', true);
  assert.equal(second.size, 0, 'deleted on the server (tombstone) leaves the cached list');
  assert.deepEqual(orders[0], ['user_notice_judgments', 'full', 'notice_id']);
  assert.deepEqual(orders[1], ['user_notice_judgments', 'delta', 'updated_at', 'notice_id']);
  assert.equal(orders[2][0], 'user_notice_ai_tombstones');
});
