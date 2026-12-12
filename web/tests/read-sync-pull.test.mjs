import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { mergeReadStates, parseReadState, readIds } from '../src/read-notices.ts';
import { loadReadBaseline, loadSavedBaseline, storeReadBaseline, loadSavedQueue, nextQueueRev, planStateSync, pushSaved, queueIntent, retireConfirmedQueue, settleSavedUpload, storeSavedBaseline, storeSavedQueue } from '../src/notice-state-sync.ts';
import { setLocalOwner } from '../src/local-scope.ts';

// 같은 계정의 다른 기기에서 읽은 공지는 앱을 다시 열 때 가져오고, 외부 공고의 읽음도 계정에 올린다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
const code = stripTypeScriptTypes(`(class { ${['  isExternalNotice(', '  isSyncable(', '  async pullReads(', '  private savedChangedSince(', '  async flushSavedQueue(', '  private async savedTombstones(', '  private savedInFlight(', '  private async readResets('].map(method).join('\n')} })`);

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
setLocalOwner('u');

function make({ rows, session = 'u', sessionIsFn, load, tombstonesFn, unreadFn, savedIds = new Set(), complete = true, rpc = async () => ({ error: null }) }) {
  const run = { stored: [], savedWrites: [] };
  const Controller = new vm.Script(code).runInNewContext({
    Date, authClient: { rpc }, client: undefined, mergeReadStates, parseReadState, readIds,
    loadNoticeStates: load ?? (async () => ({ savedIds, savedComplete: complete, read: { v: 2, entries: rows } })),
    loadSavedTombstones: tombstonesFn ?? (async () => ({ found: new Set(), unchecked: new Set() })),
    loadServerUnread: unreadFn ?? (async () => ({ unread: new Map(), unchecked: new Set() })), loadReadBaseline, storeReadBaseline,
    loadSavedBaseline, loadSavedQueue, planStateSync, pushSaved, settleSavedUpload, storeSavedBaseline, storeSavedQueue, queueIntent, retireConfirmedQueue, nextQueueRev,
    storeSaved: (items) => run.savedWrites.push(items),
    sessionIs: sessionIsFn ?? (async (_c, id) => id === session),
    storeReadState: (state) => run.stored.push(state),
  });
  const app = Object.assign(new Controller(), {
    saved: [], savedTouched: new Set(), savedChangeCount: 0, savedChangedAt: new Map(), savedChains: new Map(),
    authUserId: 'u', subscriptionsEpoch: 1, stateSyncedEpoch: 1, readPulling: false, readPulledAt: 0,
    readState: { v: 2, entries: { 'a/local': 100 } }, read: ['a/local'],
    isCurrentAccount: (id, epoch) => id === 'u' && epoch === 1,
    notices: [{ id: 'school/1', source_id: 'school' }, { id: 'ext/1', source_id: 'ext' }],
    sources: [{ id: 'school', external: false }, { id: 'ext', external: true }],
  });
  return { app, run };
}

test('read state of external postings is synced, their saved state is not', () => {
  const { app } = make({ rows: {} });
  assert.equal(app.isSyncable('ext/1', 'read'), true);
  assert.equal(app.isSyncable('ext/1', 'saved'), false);
  assert.equal(app.isSyncable('ext/1'), false);
  assert.equal(app.isSyncable('school/1', 'read'), true);
  assert.equal(app.isSyncable('missing', 'read'), false);
});

test('reopening the app merges reads made on another device, keeping local ones', async () => {
  const { app, run } = make({ rows: { 'school/1': 500, 'ext/1': 600 } });
  await app.pullReads();
  assert.deepEqual([...app.read].sort(), ['a/local', 'ext/1', 'school/1']);
  assert.equal(run.stored.length, 1);
});

test('pulling waits for the first sync, runs at most every 30 seconds, and ignores another account', async () => {
  const early = make({ rows: { 'school/1': 500 } });
  early.app.stateSyncedEpoch = -1;
  await early.app.pullReads();
  assert.deepEqual(early.app.read, ['a/local']);
  const throttled = make({ rows: { 'school/1': 500 } });
  throttled.app.readPulledAt = Date.now() - 5_000;
  await throttled.app.pullReads();
  assert.deepEqual(throttled.app.read, ['a/local']);
  const switched = make({ rows: { 'school/1': 500 }, session: 'other' });
  await switched.app.pullReads();
  assert.deepEqual(switched.app.read, ['a/local']);
  assert.equal(switched.run.stored.length, 0);
  assert.equal(switched.app.readPulling, false);
});

const savedItem = (id) => ({ id, source_id: 'school', article_no: id, title: id, url: 'https://www.skku.edu/x', posted_on: '2026-11-01', saved_at: '2026-11-02T00:00:00Z' });

test('reopening drops a save that was removed on another device', async () => {
  mem.clear(); storeSavedBaseline('u', ['school/1']);
  const { app, run } = make({ rows: {}, savedIds: new Set() });
  app.saved = [savedItem('school/1')];
  await app.pullReads();
  assert.deepEqual(app.saved, []);
  assert.equal(run.savedWrites.length, 1);
});

test('an incomplete saved query does not delete anything on reopen', async () => {
  mem.clear(); storeSavedBaseline('u', ['school/1']);
  const { app } = make({ rows: {}, savedIds: new Set(), complete: false });
  app.saved = [savedItem('school/1')];
  await app.pullReads();
  assert.deepEqual(app.saved.map((x) => x.id), ['school/1']);
});

test('a delete that could not be uploaded is retried and wins over the server value', async () => {
  mem.clear(); storeSavedBaseline('u', ['school/1']); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 5 }]]));
  const calls = [];
  const { app } = make({ rows: {}, savedIds: new Set(['school/1']), rpc: async (name, args) => { calls.push([name, args]); return { error: null }; } });
  app.saved = []; app.savedTouched = new Set(['school/1']);
  app.sessionOk = true;
  await app.pullReads();
  assert.deepEqual(app.saved, []);
  assert.deepEqual(calls, [['set_notice_saved', { p_notice_id: 'school/1', p_saved: false }]]);
  assert.equal(loadSavedQueue('u').size, 0);
  assert.equal(app.savedTouched.has('school/1'), false);
});

test('a failed retry keeps the queued delete for the next time', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 5 }]]));
  const { app } = make({ rows: {}, savedIds: new Set(['school/1']), rpc: async () => ({ error: new Error('offline') }) });
  await app.pullReads();
  assert.deepEqual([...loadSavedQueue('u')], [['school/1', { saved: false, rev: 5 }]]);
});

const gate = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('account switching while the retry guard awaits the session never sends the old account delete', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 5 }]]));
  const g = gate(); const calls = [];
  const { app } = make({ rows: {}, rpc: async (...a) => { calls.push(a); return { error: null }; }, sessionIsFn: async () => { await g.promise; return true; } });
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === 1;
  const flushing = app.flushSavedQueue({ rpc: async (...a) => { calls.push(a); return { error: null }; } }, 'u', 1);
  await tick(); app.authUserId = 'b';   // 계정이 바뀐 뒤 세션 확인이 돌아온다
  g.open(); assert.equal(await flushing, false);
  assert.equal(calls.length, 0);
  assert.equal(loadSavedQueue('u').size, 1);
});

test('uploads for one id are serialized and a late completion never clears a newer queue entry', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 5 }]]));
  const first = gate(); const sent = [];
  const client = { rpc: async (name, args) => { sent.push(args.p_saved); if (sent.length === 1) await first.promise; return { error: null }; } };
  const { app } = make({ rows: {} });
  const a = app.flushSavedQueue(client, 'u', 1, ['school/1']);
  await tick();
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 6 }]]));   // 그 사이 다시 저장
  const b = app.flushSavedQueue(client, 'u', 1, ['school/1']);
  await tick(); assert.deepEqual(sent, [false], 'second upload waits for the first');
  first.open(); await a; assert.deepEqual([...loadSavedQueue('u')], [['school/1', { saved: true, rev: 6 }]], 'older completion keeps the newer entry');
  await b; assert.deepEqual(sent, [false, true]);
  assert.equal(loadSavedQueue('u').size, 0);
});

test('a retry sends the current queue value, not a stale plan', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 9 }]]));
  const sent = []; const { app } = make({ rows: {} });
  await app.flushSavedQueue({ rpc: async (_n, args) => { sent.push(args.p_saved); return { error: null }; } }, 'u', 1);
  assert.deepEqual(sent, [true]);
});

test('a server that already matches the queued intent retires the entry and the protection', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 5 }]])); storeSavedBaseline('u', ['school/1']);
  const { app } = make({ rows: {}, savedIds: new Set() });
  app.savedTouched = new Set(['school/1']);
  await app.pullReads();
  assert.equal(loadSavedQueue('u').size, 0);
  assert.equal(app.savedTouched.has('school/1'), false);
});

test('a save made while a stale re-fetch is in flight is not removed by the late response', async () => {
  mem.clear(); storeSavedBaseline('u', []);
  const g = gate();
  const { app } = make({ rows: {}, load: async () => { await g.promise; return { savedIds: new Set(), savedComplete: true, read: { v: 2, entries: {} } }; } });
  const pulling = app.pullReads();
  await tick();
  // 조회 중에 저장이 성공해 큐·보호가 정리되고 기준선도 올라간 상황
  app.saved = [savedItem('school/1')]; app.savedChangeCount = 1; app.savedChangedAt.set('school/1', 1); storeSavedBaseline('u', ['school/1']);
  g.open(); await pulling;
  assert.deepEqual(app.saved.map((x) => x.id), ['school/1']);
});

test('external postings never enter the persistent queue', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['ext/1', { saved: true, rev: 1 }]]));
  const sent = []; const { app } = make({ rows: {} });
  assert.equal(await app.flushSavedQueue({ rpc: async (...a) => { sent.push(a); return { error: null }; } }, 'u', 1), true);
  assert.equal(sent.length, 0);
  assert.equal(loadSavedQueue('u').size, 0);
});

test('first sync without a baseline drops a local save the server marks as unsaved (tombstone) and never re-uploads it', async () => {
  mem.clear();   // 기준선 없음
  const calls = [];
  const { app } = make({ rows: {}, savedIds: new Set(), tombstonesFn: async (_c, _u, ids) => ({ found: new Set(ids.filter((id) => id === 'school/1')), unchecked: new Set() }), rpc: async (...a) => { calls.push(a); return { error: null }; } });
  app.saved = [savedItem('school/1'), savedItem('school/2')];
  await app.pullReads();
  assert.deepEqual(app.saved.map((x) => x.id), ['school/2'], 'only the unsaved-elsewhere one is removed; a save the server never saw stays');
  assert.deepEqual(calls, []);
});

test('tombstones do not remove a save touched on this device or waiting in the queue, and failures delete nothing', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/2', { saved: true, rev: 3 }]]));
  const asked = [];
  const { app } = make({ rows: {}, savedIds: new Set(), tombstonesFn: async (_c, _u, ids) => { asked.push(ids); return { found: new Set(['school/1', 'school/2', 'school/3']), unchecked: new Set() }; } });
  app.saved = [savedItem('school/1'), savedItem('school/2'), savedItem('school/3')]; app.savedTouched = new Set(['school/1']);
  await app.pullReads();
  assert.deepEqual(asked, [['school/3']], 'touched and queued ids are not even asked about');
  assert.deepEqual(app.saved.map((x) => x.id).sort(), ['school/1', 'school/2']);
  mem.clear();
  const failing = make({ rows: {}, savedIds: new Set(), tombstonesFn: async (_c, _u, ids) => ({ found: new Set(), unchecked: new Set(ids) }) });
  failing.app.saved = [savedItem('school/1')];
  await failing.app.pullReads();
  assert.deepEqual(failing.app.saved.map((x) => x.id), ['school/1']);
});

test('an account switch while the tombstone lookup is in flight changes nothing', async () => {
  mem.clear();
  const g = gate();
  const { app, run } = make({ rows: {}, savedIds: new Set(), tombstonesFn: async () => { await g.promise; return { found: new Set(['school/1']), unchecked: new Set() }; } });
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === 1;
  app.saved = [savedItem('school/1')];
  const pulling = app.pullReads();
  await tick(); app.authUserId = 'b'; g.open(); await pulling;
  assert.deepEqual(app.saved.map((x) => x.id), ['school/1']);
  assert.equal(run.savedWrites.length, 0);
});

test('a failed tombstone lookup neither re-uploads nor removes the local-only save (held until the next pull)', async () => {
  mem.clear();
  const { app } = make({ rows: {}, savedIds: new Set(), tombstonesFn: async (_c, _u, ids) => ({ found: new Set(), unchecked: new Set(ids) }) });
  app.saved = [savedItem('school/1')];
  await app.pullReads();
  assert.deepEqual(app.saved.map((x) => x.id), ['school/1']);
});

test('save, failed upload, app restart (touched lost): the queued save survives the next pull and is retried', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 8 }]]));   // 큐 쓰기가 업로드보다 먼저라 재시작 뒤에도 남아 있다
  const asked = []; const seen = [];
  const { app } = make({ rows: {}, savedIds: new Set(), tombstonesFn: async (_c, _u, ids) => { asked.push(ids); return { found: new Set(['school/1']), unchecked: new Set() }; },
    rpc: async (name, args) => { seen.push([name, args.p_saved, [...loadSavedQueue('u').keys()]]); return { error: null }; } });
  app.saved = [savedItem('school/1')]; app.savedTouched = new Set();   // 재시작: touched 소실
  await app.pullReads();
  assert.deepEqual(asked, []);
  assert.deepEqual(app.saved.map((x) => x.id), ['school/1']);
  assert.deepEqual(seen, [['set_notice_saved', true, ['school/1']]], 'the queue entry is still there while the RPC runs');
  assert.equal(loadSavedQueue('u').size, 0);
});

test('save while an unsave is still in flight: a pull does not retire the new save, and the late unsave cannot erase it', async () => {
  mem.clear();
  const g = gate(); const sent = [];
  const rpc = async (_n, args) => { sent.push(args.p_saved); if (sent.length === 1) await g.promise; return { error: null }; };
  const { app } = make({ rows: {}, savedIds: new Set(['school/1']), rpc });   // 서버는 아직 저장됨
  const client = { rpc };
  storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 1 }]]));
  const unsave = app.flushSavedQueue(client, 'u', 1, ['school/1']);
  await tick();
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 2 }]]));   // 다시 저장
  app.saved = [savedItem('school/1')]; app.savedChangeCount = 1; app.savedChangedAt.set('school/1', 1);
  const resave = app.flushSavedQueue(client, 'u', 1, ['school/1']);
  app.savedChangedAt.clear(); app.savedChangeCount = 0;   // 이 pull은 그 뒤에 시작한다(변경은 pull 시작 전)
  const pulling = app.pullReads();
  await tick(); await tick();
  assert.equal(loadSavedQueue('u').get('school/1')?.rev, 2, 'the in-flight id is not retired');
  g.open(); await unsave; await resave; await pulling;
  assert.deepEqual(sent, [false, true]);
});

const NOW = 1_800_000_000_000;
const unreadRows = (map, unchecked = []) => async () => ({ unread: new Map(Object.entries(map)), unchecked: new Set(unchecked) });

test('marking unread on another device is followed here and never re-uploaded (baseline: this device read state unchanged since it matched the server)', async () => {
  mem.clear(); storeReadBaseline('u', new Map([['school/1', 500]]));
  const { app, run } = make({ rows: {}, unreadFn: unreadRows({ 'school/1': NOW }) });
  app.readState = { v: 2, entries: { 'school/1': 500 } }; app.read = ['school/1'];
  await app.pullReads();
  assert.equal(app.readState.entries['school/1'] < 0, true);
  assert.deepEqual(app.read, []);
  assert.equal(loadReadBaseline('u').has('school/1'), false);
});

test('a read made here after the server went unread (stamp differs from the baseline) is kept', async () => {
  mem.clear(); storeReadBaseline('u', new Map([['school/1', 500]]));
  const { app } = make({ rows: {}, unreadFn: unreadRows({ 'school/1': 400 }) });
  app.readState = { v: 2, entries: { 'school/1': 900 } }; app.read = ['school/1'];
  await app.pullReads();
  assert.equal(app.readState.entries['school/1'], 900);
});

test('without a baseline the server updated_at must be clearly newer than the local read time', async () => {
  mem.clear();
  const newer = make({ rows: {}, unreadFn: unreadRows({ 'school/1': 10_000 }) });
  newer.app.readState = { v: 2, entries: { 'school/1': 1000 } }; newer.app.read = ['school/1'];
  await newer.app.pullReads();
  assert.equal(newer.app.readState.entries['school/1'] < 0, true);
  mem.clear();
  const close = make({ rows: {}, unreadFn: unreadRows({ 'school/1': 3000 }) });   // 5초 안의 차이는 시계 오차로 본다
  close.app.readState = { v: 2, entries: { 'school/1': 1000 } }; close.app.read = ['school/1'];
  await close.app.pullReads();
  assert.equal(close.app.readState.entries['school/1'], 1000);
});

test('a failed unread lookup changes nothing', async () => {
  mem.clear(); storeReadBaseline('u', new Map([['school/1', 500]]));
  const { app } = make({ rows: {}, unreadFn: unreadRows({}, ['school/1']) });
  app.readState = { v: 2, entries: { 'school/1': 500 } }; app.read = ['school/1'];
  await app.pullReads();
  assert.equal(app.readState.entries['school/1'], 500);
});

test('an account switch while the unread lookup is in flight changes nothing', async () => {
  mem.clear(); storeReadBaseline('u', new Map([['school/1', 500]]));
  const g = gate();
  const { app } = make({ rows: {}, unreadFn: async () => { await g.promise; return { unread: new Map([['school/1', NOW]]), unchecked: new Set() }; } });
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === 1;
  app.readState = { v: 2, entries: { 'school/1': 500 } }; app.read = ['school/1'];
  const pulling = app.pullReads(); await tick(); app.authUserId = 'b'; g.open(); await pulling;
  assert.equal(app.readState.entries['school/1'], 500);
});
