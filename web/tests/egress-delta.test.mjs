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

// 공지 표를 흉내 낸다: 전체 조회(range)와 변경분 조회(gte updated_at)를 따로 센다.
function feedClient(db) {
  const calls = { full: 0, delta: [], rows: 0 };
  const sources = [{ id: 's', name: 'S', url: 'u', last_success_at: '2026-12-17T01:00:00Z', external: false }];
  const ordered = () => [...db.rows].sort((a, b) => (b.posted_on < a.posted_on ? -1 : b.posted_on > a.posted_on ? 1 : b.first_seen < a.first_seen ? -1 : b.first_seen > a.first_seen ? 1 : b.id < a.id ? -1 : 1));
  const give = (rows) => { calls.rows += rows.length; return { data: rows.map(({ updated_at: _u, ...row }) => row), error: null }; };
  const client = {
    rpc: async () => db.noSignature ? { data: null, error: { message: 'missing' } }
      : { data: [{ total: db.rows.length, latest: db.rows.map((r) => r.updated_at).sort().at(-1) ?? null }], error: null },
    from: (t) => {
      let since = null;
      const c = { select: () => c, gte: (k, v) => { assert.equal(k, 'updated_at'); since = v; return c; },
        order: () => (t === 'platform_sources' ? Promise.resolve({ data: sources, error: null }) : c),
        limit: async (n) => { calls.delta.push(since); if (db.deltaError) return { data: null, error: { message: 'x' } };
          return give(ordered().filter((r) => Date.parse(r.updated_at) >= Date.parse(since)).slice(0, n)); },
        range: async (from, to) => { if (from === 0) calls.full += 1; return give(ordered().slice(from, to + 1)); } };
      return c;
    },
  };
  return { client, calls };
}
const feedRow = (id, minute, extra = {}) => ({ id, title: id, posted_on: '2026-12-17', first_seen: '2026-12-17T00:00:00+00:00', updated_at: new Date(Date.UTC(2026, 11, 17, 1, minute)).toISOString(), ...extra });
const ids = (feed) => feed.notices.map((n) => n.id);

test('feed memo: unchanged signature reads no notices; a change reads only changed rows and keeps the full-read order', async () => {
  const db = { rows: [feedRow('a/1', 0), feedRow('a/2', 1), feedRow('a/3', 2, { posted_on: '2026-12-16' })] };
  const { client, calls } = feedClient(db), memo = { value: null }, t0 = 1_000_000;
  await loadPublicFeed(client, memo, t0);
  await loadPublicFeed(client, memo, t0 + 5 * 60_000);
  assert.deepEqual([calls.full, calls.delta.length, calls.rows], [1, 0, 3]);
  assert.equal(memo.downloaded, false);
  // 하나는 고쳐지고 하나는 새로 들어온다(40분 뒤라 겹침 10분 밖의 옛 행은 다시 받지 않는다)
  db.rows[2] = feedRow('a/3', 42, { title: '고친 제목', posted_on: '2026-12-16' });
  db.rows.push(feedRow('a/4', 43));
  const next = await loadPublicFeed(client, memo, t0 + 40 * 60_000);
  assert.deepEqual([calls.full, calls.delta.length, calls.rows], [1, 1, 7], 'overlap re-reads the tail, never the whole list');
  assert.deepEqual(ids(next), ids(await loadPublicFeed(client, undefined, t0)), 'same order as a full read');
  assert.equal(next.notices.find((n) => n.id === 'a/3').title, '고친 제목');
  assert.equal(memo.downloaded, true, 'the merged list is stored on the device');
  assert.equal(memo.value.at, t0, 'a merge does not postpone the daily full read');
});

test('feed memo: a deletion, a failed delta, a missing signature and a day-old memo all fall back to the full read', async () => {
  const db = { rows: [feedRow('a/1', 0), feedRow('a/2', 1), feedRow('a/3', 30)] };
  const { client, calls } = feedClient(db), memo = { value: null }, t0 = 1_000_000;
  await loadPublicFeed(client, memo, t0);
  db.rows.splice(1, 1);
  assert.deepEqual(ids(await loadPublicFeed(client, memo, t0 + 1000)), ['a/3', 'a/1'], 'the deleted notice is gone');
  assert.equal(calls.full, 2);
  // 지워진 수만큼 새로 들어와 개수가 같아도 지워진 글이 남지 않는다
  db.rows[0] = feedRow('a/9', 50);
  assert.deepEqual(ids(await loadPublicFeed(client, memo, t0 + 2000)), ['a/9', 'a/3']);
  assert.equal(calls.full, 3);
  db.rows.push(feedRow('a/10', 55)); db.deltaError = true;
  assert.equal(ids(await loadPublicFeed(client, memo, t0 + 3000)).length, 3);
  assert.equal(calls.full, 4);
  await loadPublicFeed(client, memo, t0 + 3000 + 25 * 3600_000);
  assert.equal(calls.full, 5, 'once a day everything is read again');
  db.noSignature = true;
  await loadPublicFeed(client, memo, t0); await loadPublicFeed(client, memo, t0);
  assert.equal(calls.full, 7, 'no signature means no reuse');
});

test('feed memo: a change committed late (older than the newest stamp) is picked up within an hour', async () => {
  const db = { rows: [feedRow('a/1', 0), feedRow('a/2', 30)] };
  const { client, calls } = feedClient(db), memo = { value: null }, t0 = 1_000_000;
  await loadPublicFeed(client, memo, t0);
  db.rows[0] = feedRow('a/1', 28, { title: '늦게 커밋된 수정' });   // 개수도 가장 늦은 시각도 그대로다
  await loadPublicFeed(client, memo, t0 + 59 * 60_000);
  assert.equal(calls.delta.length, 0);
  const feed = await loadPublicFeed(client, memo, t0 + 61 * 60_000);
  assert.equal(feed.notices.find((n) => n.id === 'a/1').title, '늦게 커밋된 수정');
  assert.equal(calls.full, 1);
  await loadPublicFeed(client, memo, t0 + 62 * 60_000);
  assert.equal(calls.delta.length, 1, 'checked once per hour, not on every refresh');
});

test('feed memo: more changes than one page reads the full list', async () => {
  const db = { rows: Array.from({ length: 1500 }, (_, i) => feedRow(`a/${i}`, 0)) };
  const { client, calls } = feedClient(db), memo = { value: null };
  await loadPublicFeed(client, memo, 1000);
  db.rows = db.rows.map((r, i) => i < 1200 ? feedRow(r.id, 30) : r);
  const feed = await loadPublicFeed(client, memo, 2000);
  assert.equal(calls.full, 2); assert.equal(feed.notices.length, 1500);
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
