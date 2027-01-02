import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test, { beforeEach } from 'node:test';
import vm from 'node:vm';
import { mergeReadStates, parseReadState, readIds, setReadState } from '../src/read-notices.ts';
import { loadSavedApplied, storeSavedApplied, loadSavedVersions, storeSavedVersions, loadReadQueue, storeReadQueue, loadReadVersions, storeReadVersions, settleReadUpload, pushRead, loadSavedBaseline, loadSavedQueue, nextQueueRev, planStateSync, pushSaved, queueIntent, retireConfirmedQueue, settleSavedUpload, storeSavedBaseline, storeSavedQueue } from '../src/notice-state-sync.ts';
import { setLocalOwner } from '../src/local-scope.ts';
import { toggleSaved } from '../src/saved-notices.ts';
import { connectionChain } from '../src/connection-chain.ts';

// 같은 계정의 다른 기기에서 읽은 공지는 앱을 다시 열 때 가져오고, 외부 공고의 읽음도 계정에 올린다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
const code = stripTypeScriptTypes(`(class { ${['  private isCurrentAccount(', '  isExternalNotice(', '  isSyncable(', '  async pullReads(', '  private savedChangedSince(', '  async flushSavedQueue(', '  private async savedTombstones(', '  private savedInFlight(', '  private readSyncStart(', '  private applyReadSync(', '  async flushReadQueue(', '  updateRead(', '  toggleSave(', '  async syncStates('].map(method).join('\n')} })`);

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
setLocalOwner('u');
beforeEach(() => { mem.clear(); setLocalOwner('u'); });

function make({ details = async () => [], rows, versions = new Map(), readComplete = true, session = 'u', sessionIsFn, load, tombstonesFn, savedIds = new Set(), complete = true, rpc = async () => ({ error: null }) }) {
  const run = { stored: [], savedWrites: [] };
  const Controller = new vm.Script(code).runInNewContext({ isRestricted: () => false, restriction: { probe() {}, blocked: () => false },
    Date, authClient: { rpc }, client: undefined, mergeReadStates, parseReadState, readIds, setReadState, connectionChain,
    loadSavedNoticeDetails: details, loadSavedApplied, storeSavedApplied,
    loadNoticeStates: load ?? (async () => ({ savedIds, savedComplete: complete, read: { v: 2, entries: rows }, readVersions: versions, readComplete })),
    loadSavedVersions, storeSavedVersions, loadReadQueue, storeReadQueue, loadReadVersions, storeReadVersions, settleReadUpload, pushRead, toggleSaved,
    loadSavedTombstones: tombstonesFn ?? (async () => ({ found: new Set(), unchecked: new Set() })),
    loadSavedBaseline, loadSavedQueue, planStateSync, pushSaved, settleSavedUpload, storeSavedBaseline, storeSavedQueue, queueIntent, retireConfirmedQueue, nextQueueRev,
    storeSaved: (items) => run.savedWrites.push(items),
    sessionIs: sessionIsFn ?? (async (_c, id) => id === session),
    storeReadState: (state) => run.stored.push(state),
  });
  const app = Object.assign(new Controller(), {
    saved: [], savedTouched: new Set(), savedChangeCount: 0, savedChangedAt: new Map(), savedChains: new Map(), readWrites: new Map(), readChains: new Map(),
    authUserId: 'u', subscriptionsEpoch: 1, stateSyncedEpoch: 1, readPulling: false, readPulledAt: 0,
    liveFeedReady: true, exploreSavedStatus: 'idle', stateChain: null,
    readState: { v: 2, entries: { 'a/local': 100 } }, read: ['a/local'],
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

test('B follows A unread and a restarted B never uploads its stale positive read', async () => {
  mem.clear(); storeReadVersions('u', new Map([['school/1', 1]]));
  const sent = [];
  const { app, run } = make({ rows: {}, versions: new Map([['school/1', 2]]), rpc: async (...args) => { sent.push(args); return { error: null }; } });
  app.readState = { v: 2, entries: { 'school/1': 9999999999999 } }; app.read = ['school/1'];
  await app.pullReads();
  assert.ok(!app.read.includes('school/1'));
  assert.equal(loadReadVersions('u').get('school/1'), 2);
  const restarted = make({ rows: {}, versions: new Map([['school/1', 2]]), rpc: async (...args) => { sent.push(args); return { error: null }; } });
  restarted.app.readState = run.stored.at(-1); restarted.app.read = readIds(restarted.app.readState);
  await restarted.app.pullReads();
  assert.ok(!restarted.app.read.includes('school/1'));
  assert.deepEqual(sent, []);
});

test('a durable new read on B is protected against A unread and its failed upload remains queued', async () => {
  mem.clear(); storeReadQueue('u', new Map([['school/1', { read: true, rev: 1 }]]));
  const sent = [];
  const { app } = make({ rows: {}, versions: new Map([['school/1', 2]]), rpc: async (_n, args) => { sent.push(args.p_read); return { error: new Error('offline') }; } });
  app.readState = { v: 2, entries: { 'school/1': 100 } }; app.read = ['school/1'];
  await app.pullReads();
  assert.ok(app.read.includes('school/1'));
  assert.deepEqual(sent, [true]);
  assert.equal(loadReadQueue('u').get('school/1').rev, 1);
  assert.equal(loadReadVersions('u').has('school/1'), false);
});

test('failed and incomplete reads change neither local reads nor the observed versions nor queued intent', async () => {
  for (const failed of [false, true]) {
    mem.clear(); storeReadVersions('u', new Map([['school/1', 1]])); storeReadQueue('u', new Map([['ext/1', { read: true, rev: 2 }]]));
    const sent = [];
    const { app, run } = make({ rows: {}, versions: new Map([['school/1', 2]]), readComplete: false,
      ...(failed ? { load: async () => { throw new Error('offline'); } } : {}),
      rpc: async (...args) => { sent.push(args); return { error: null }; } });
    app.readState = { v: 2, entries: { 'school/1': 100 } }; app.read = ['school/1'];
    await app.pullReads();
    assert.deepEqual([...app.read], ['school/1']);
    assert.equal(run.stored.length, 0);
    assert.equal(loadReadVersions('u').get('school/1'), 1);
    assert.equal(loadReadQueue('u').size, 1);
    assert.deepEqual(sent, []);
  }
});

test('an account/epoch switch while the read response or session check awaits changes no read storage', async () => {
  for (const duringSession of [false, true]) {
    mem.clear(); storeReadVersions('u', new Map([['school/1', 1]]));
    const g = gate();
    const { app, run } = make({ rows: {}, versions: new Map([['school/1', 2]]),
      ...(duringSession ? { sessionIsFn: async () => { await g.promise; return true; } } :
        { load: async () => { await g.promise; return { savedIds: new Set(), read: { v: 2, entries: {} }, readVersions: new Map([['school/1', 2]]) }; } }) });
    app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === app.subscriptionsEpoch;
    const pulling = app.pullReads(); await tick(); app.authUserId = 'b'; app.subscriptionsEpoch = 2; g.open(); await pulling;
    assert.equal(run.stored.length, 0);
    assert.equal(loadReadVersions('u').get('school/1'), 1);
    assert.equal(loadReadVersions('b').size, 0);
  }
});

test('initial sync follows the server unread before the upload stage instead of resurrecting B stale read', async () => {
  storeReadVersions('u', new Map([['school/1', 1]]));
  const sent = [];
  const { app } = make({ rows: {}, versions: new Map([['school/1', 2]]), rpc: async (...a) => { sent.push(a); return { error: null }; } });
  app.stateSyncedEpoch = -1; app.readState = { v: 2, entries: { 'school/1': 9999999999999 } }; app.read = ['school/1'];
  await app.syncStates();
  assert.equal(app.stateSyncedEpoch, 1);
  assert.deepEqual([...app.read], []);
  assert.equal(loadReadVersions('u').get('school/1'), 2);
  assert.deepEqual(sent, []);
});

test('incomplete initial reads leave reads pending but finish saved sync; a later pull retries reads', async () => {
  storeReadQueue('u', new Map([['school/1', { read: true, rev: 3 }]]));
  storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 4 }]]));
  let complete = false; let loads = 0; const sent = [];
  const { app, run } = make({ rows: {}, load: async () => {
    loads++; return { savedIds: new Set(complete ? [] : ['school/1']), savedComplete: true,
      read: { v: 2, entries: {} }, readVersions: new Map([['school/1', 2]]), readComplete: complete };
  }, rpc: async (name, args) => { sent.push([name, args]); return { error: null }; } });
  app.stateSyncedEpoch = -1; app.readState = { v: 2, entries: { 'school/1': 100 } }; app.read = ['school/1'];
  await app.syncStates();
  assert.equal(app.stateSyncedEpoch, 1, 'saved sync must not remain blocked by the read page cap');
  assert.equal(app.exploreSavedStatus, 'ready');
  assert.equal(run.stored.length, 0);
  assert.equal(loadReadQueue('u').size, 1);
  assert.equal(loadSavedQueue('u').size, 0);
  assert.deepEqual(sent, [['set_notice_saved_v2', { p_notice_id: 'school/1', p_saved: false }]]);
  complete = true;
  await app.pullReads();
  assert.equal(loads, 2);
  assert.equal(app.stateSyncedEpoch, 1);
  assert.deepEqual(sent.at(-1), ['set_notice_read_v2', { p_notice_id: 'school/1', p_read: true, p_expected_rev: 0 }]);
  assert.equal(loadReadQueue('u').size, 0);
});

test('initial sync rechecks epoch after the live session promise before changing read storage', async () => {
  const g = gate();
  const { app, run } = make({ rows: {}, versions: new Map([['school/1', 2]]), sessionIsFn: async () => { await g.promise; return true; } });
  app.stateSyncedEpoch = -1;
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === app.subscriptionsEpoch;
  const syncing = app.syncStates(); await tick(); app.authUserId = 'b'; app.subscriptionsEpoch = 2; g.open(); await syncing;
  assert.equal(run.stored.length, 0);
  assert.equal(loadReadVersions('u').size, 0);
  assert.equal(loadReadVersions('b').size, 0);
});

test('a direct read is queued before sending; even if completed during a fetch its older unread response cannot undo it', async () => {
  for (const beforeFetch of [false, true]) {
    mem.clear(); storeReadVersions('u', new Map([['school/1', 1]]));
    const fetchGate = gate(), rpcGate = gate(); let uploaded; const sent = [];
    const { app } = make({ rows: {}, load: async () => {
      await fetchGate.promise;
      return { savedIds: new Set(), read: { v: 2, entries: {} }, readVersions: new Map([['school/1', 2]]) };
    }, rpc: async (_n, args) => {
      assert.equal(loadReadQueue('u').get('school/1').read, true, 'durable intent exists before RPC');
      sent.push(args.p_read); await rpcGate.promise; return { error: null };
    } });
    app.uploadStates = (run) => { uploaded = run(async () => true); };
    if (beforeFetch) { app.updateRead(['school/1'], true); await tick(); }
    const pulling = app.pullReads(); await tick();
    if (!beforeFetch) app.updateRead(['school/1'], true);
    rpcGate.open(); await uploaded;
    assert.equal(loadReadQueue('u').size, 0);
    fetchGate.open(); await pulling;
    assert.ok(app.read.includes('school/1'));
    assert.equal(loadReadVersions('u').get('school/1'), 1, 'stale protected version is not acknowledged');
    assert.deepEqual(sent, [true]);
  }
});

test('read RPCs for one id are serialized and late completion preserves a later same-value queue revision', async () => {
  storeReadQueue('u', new Map([['school/1', { read: false, rev: 5 }]]));
  const first = gate(); const sent = [];
  const client = { rpc: async (_name, args) => { sent.push(args.p_read); if (sent.length === 1) await first.promise; return { error: null }; } };
  const { app } = make({ rows: {} });
  const a = app.flushReadQueue(client, 'u', 1);
  await tick(); storeReadQueue('u', new Map([['school/1', { read: false, rev: 7 }]]));
  const b = app.flushReadQueue(client, 'u', 1);
  await tick(); assert.deepEqual(sent, [false]);
  first.open(); await a;
  assert.equal(loadReadQueue('u').get('school/1')?.rev, 7);
  await b;
  assert.deepEqual(sent, [false, false]);
  assert.equal(loadReadQueue('u').size, 0);
});

test('read upload rechecks account and epoch after an awaited session; sends nothing and keeps the originating queue', async () => {
  storeReadQueue('u', new Map([['school/1', { read: false, rev: 1 }]]));
  const g = gate(); const sent = [];
  const { app } = make({ rows: {}, sessionIsFn: async () => { await g.promise; return true; } });
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === app.subscriptionsEpoch;
  const uploading = app.flushReadQueue({ rpc: async (...a) => { sent.push(a); return { error: null }; } }, 'u', 1);
  await tick(); app.authUserId = 'b'; app.subscriptionsEpoch = 2;
  storeReadQueue('b', new Map([['school/1', { read: true, rev: 2 }]]));
  g.open(); assert.equal(await uploading, false);
  assert.deepEqual(sent, []);
  assert.equal(loadReadQueue('u').get('school/1').read, false);
  assert.equal(loadReadQueue('b').get('school/1').read, true);
});

test('a late read RPC completion settles only its originating account', async () => {
  storeReadQueue('u', new Map([['school/1', { read: false, rev: 1 }]]));
  const g = gate();
  const { app } = make({ rows: {} });
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === app.subscriptionsEpoch;
  const uploading = app.flushReadQueue({ rpc: async () => { await g.promise; return { error: null }; } }, 'u', 1);
  await tick(); app.authUserId = 'b'; app.subscriptionsEpoch = 2; setLocalOwner('b');
  storeReadQueue('b', new Map([['school/1', { read: true, rev: 1 }]]));
  g.open(); assert.equal(await uploading, true);
  assert.equal(loadReadQueue('u').size, 0);
  assert.equal(loadReadQueue('b').get('school/1').read, true);
});

test('disabled localStorage still protects and uploads a direct read within this tab', async () => {
  const storage = globalThis.localStorage;
  const sent = []; let uploading;
  try {
    globalThis.localStorage = { getItem: () => { throw new Error('disabled'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('disabled'); } };
    const { app } = make({ rows: {}, rpc: async (_name, args) => { sent.push(args.p_read); return { error: null }; } });
    app.uploadStates = (run) => { uploading = run(async () => true); };
    app.updateRead(['school/1'], false);
    assert.equal(loadReadQueue('u').get('school/1').read, false);
    await uploading;
    assert.deepEqual(sent, [false]);
    assert.equal(loadReadQueue('u').size, 0);
  } finally {
    globalThis.localStorage = storage;
    storeReadQueue('u', new Map());
  }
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
  const { app } = make({ rows: {}, savedIds: new Set(['school/1']), rpc: async (name, args) => { calls.push([name, args]); return { data: 1, error: null }; } });
  app.saved = []; app.savedTouched = new Set(['school/1']);
  app.sessionOk = true;
  await app.pullReads();
  assert.deepEqual(app.saved, []);
  assert.deepEqual(calls, [['set_notice_saved_v2', { p_notice_id: 'school/1', p_saved: false }]]);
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
  const { app } = make({ rows: {}, rpc: async (...a) => { calls.push(a); return { data: 1, error: null }; }, sessionIsFn: async () => { await g.promise; return true; } });
  app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === 1;
  const flushing = app.flushSavedQueue({ rpc: async (...a) => { calls.push(a); return { data: 1, error: null }; } }, 'u', 1);
  await tick(); app.authUserId = 'b';   // 계정이 바뀐 뒤 세션 확인이 돌아온다
  g.open(); assert.equal(await flushing, false);
  assert.equal(calls.length, 0);
  assert.equal(loadSavedQueue('u').size, 1);
});

test('uploads for one id are serialized and a late completion never clears a newer queue entry', async () => {
  mem.clear(); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 5 }]]));
  const first = gate(); const sent = [];
  const client = { rpc: async (name, args) => { sent.push(args.p_saved); if (sent.length === 1) await first.promise; return { data: 1, error: null }; } };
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
  await app.flushSavedQueue({ rpc: async (_n, args) => { sent.push(args.p_saved); return { data: 1, error: null }; } }, 'u', 1);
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
  assert.equal(await app.flushSavedQueue({ rpc: async (...a) => { sent.push(a); return { data: 1, error: null }; } }, 'u', 1), true);
  assert.equal(sent.length, 0);
  assert.equal(loadSavedQueue('u').size, 0);
});

test('first sync without a baseline drops a local save the server marks as unsaved (tombstone) and never re-uploads it', async () => {
  mem.clear();   // 기준선 없음
  const calls = [];
  const { app } = make({ rows: {}, savedIds: new Set(), tombstonesFn: async (_c, _u, ids) => ({ found: new Set(ids.filter((id) => id === 'school/1')), unchecked: new Set() }), rpc: async (...a) => { calls.push(a); return { data: 1, error: null }; } });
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
    rpc: async (name, args) => { seen.push([name, args.p_saved, [...loadSavedQueue('u').keys()]]); return { data: 1, error: null }; } });
  app.saved = [savedItem('school/1')]; app.savedTouched = new Set();   // 재시작: touched 소실
  await app.pullReads();
  assert.equal(asked.length, 0);
  assert.deepEqual(app.saved.map((x) => x.id), ['school/1']);
  assert.deepEqual(seen, [['set_notice_saved_v2', true, ['school/1']]], 'the queue entry is still there while the RPC runs');
  assert.equal(loadSavedQueue('u').size, 0);
});

test('save while an unsave is still in flight: a pull does not retire the new save, and the late unsave cannot erase it', async () => {
  mem.clear();
  const g = gate(); const sent = [];
  const rpc = async (_n, args) => { sent.push(args.p_saved); if (sent.length === 1) await g.promise; return { data: 1, error: null }; };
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

test('an unsave that started before the pull and finished before its response is not undone by the old response', async () => {
  mem.clear(); storeSavedBaseline('u', ['school/1']); storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 4 }]]));
  const g = gate();
  const { app } = make({ rows: {}, load: async () => { await g.promise; return { savedIds: new Set(['school/1']), savedComplete: true, read: { v: 2, entries: {} } }; } });
  app.saved = []; app.savedTouched = new Set(['school/1']);
  const pulling = app.pullReads(); await tick();
  // 해제가 응답보다 먼저 끝나 큐와 보호 표시가 모두 정리된다
  storeSavedQueue('u', new Map()); app.savedTouched = new Set();
  g.open(); await pulling;
  assert.deepEqual(app.saved.map((x) => x.id), [], 'the stale server value must not bring the removed save back');
});

test('saved CAS applied result records observation and baseline; queue entries retain their first baseline', async () => {
  storeSavedBaseline('u', []);
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 10, base: 2 }]]));
  const sent = [];
  const { app } = make({ rows: {} });
  app.savedTouched.add('school/1');
  const client = { rpc: async (_name, args) => { sent.push(args); return { data: '3', error: null }; } };
  assert.equal(await app.flushSavedQueue(client, 'u', 1), true);
  assert.deepEqual(sent, [{ p_notice_id: 'school/1', p_saved: true, p_expected_rev: 2 }]);
  assert.equal(loadSavedVersions('u').get('school/1'), 3);
  assert.deepEqual([...loadSavedBaseline('u')], ['school/1']);
  assert.equal(loadSavedQueue('u').size, 0);
  assert.equal(app.savedTouched.has('school/1'), false);
});

test('saved CAS conflict deletes matching queue and touched only; it leaves baseline and observation unchanged', async () => {
  for (const saved of [true, false]) {
    mem.clear();
    storeSavedBaseline('u', ['other']);
    storeSavedVersions('u', new Map([['school/1', 2]]));
    storeSavedQueue('u', new Map([['school/1', { saved, rev: 11, base: 1 }]]));
    const { app } = make({ rows: {} });
    app.savedTouched.add('school/1');
    app.showToast = () => assert.fail('conflicts stay silent');
    assert.equal(await app.flushSavedQueue({ rpc: async (_n, args) => {
      assert.equal(args.p_expected_rev, 1, 'later observations cannot advance queued baseline');
      return { data: null, error: null };
    } }, 'u', 1), true);
    assert.equal(loadSavedQueue('u').size, 0);
    assert.equal(app.savedTouched.has('school/1'), false);
    assert.deepEqual([...loadSavedBaseline('u')], ['other']);
    assert.equal(loadSavedVersions('u').get('school/1'), 2);
    assert.equal(app.savedRevApplied?.size ?? 0, 0);
  }
});

test('same-tab fast unsave then resave uses applied server revision while preserving first baseline', async () => {
  storeSavedVersions('u', new Map([['school/1', 1]]));
  storeSavedBaseline('u', ['school/1']);
  storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 1, base: 1 }]]));
  const first = gate(); const sent = [];
  let serverRev = 1;
  const client = { rpc: async (_name, args) => {
    sent.push(args);
    if (sent.length === 1) await first.promise;
    if (args.p_expected_rev < serverRev) return { data: null, error: null };
    return { data: ++serverRev, error: null };
  } };
  const { app } = make({ rows: {} });
  const unsave = app.flushSavedQueue(client, 'u', 1);
  await tick();
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 2, base: 1 }]]));
  const resave = app.flushSavedQueue(client, 'u', 1);
  await tick(); assert.equal(sent.length, 1);
  first.open(); await unsave;
  assert.equal(loadSavedQueue('u').get('school/1').base, 1);
  await resave;
  assert.deepEqual(sent.map((args) => [args.p_saved, args.p_expected_rev]), [[false, 1], [true, 2]]);
  assert.equal(serverRev, 3);
  assert.equal(loadSavedVersions('u').get('school/1'), 3);
  assert.equal(loadSavedQueue('u').size, 0);
  assert.deepEqual([...loadSavedBaseline('u')], ['school/1']);
});

test('unobserved saved queue baseline remains unconditional even with an observation and tab-applied version', async () => {
  storeSavedVersions('u', new Map([['school/1', 9]]));
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 2 }]]));
  const { app } = make({ rows: {} });
  app.savedRevApplied = new Map([['u|school/1', 10]]);
  await app.flushSavedQueue({ rpc: async (_name, args) => {
    assert.deepEqual(args, { p_notice_id: 'school/1', p_saved: true });
    return { data: 11, error: null };
  } }, 'u', 1);
  assert.equal(loadSavedVersions('u').get('school/1'), 11);
});

test('a late saved conflict cannot delete a newer queue entry or its protection', async () => {
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 1, base: 1 }]]));
  const g = gate();
  const { app } = make({ rows: {} });
  app.savedTouched.add('school/1');
  const flushing = app.flushSavedQueue({ rpc: async () => { await g.promise; return { data: null, error: null }; } }, 'u', 1);
  await tick();
  storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 2, base: 1 }]]));
  g.open(); await flushing;
  assert.equal(loadSavedQueue('u').get('school/1').rev, 2);
  assert.equal(app.savedTouched.has('school/1'), true);
});

test('a late saved completion only updates originating account storage and account-keyed applied memory', async () => {
  for (const rev of [null, 2]) {
    mem.clear();
    storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 1, base: 1 }]]));
    storeSavedBaseline('u', []);
    const g = gate(); const { app } = make({ rows: {} });
    app.isCurrentAccount = (id, epoch) => id === app.authUserId && epoch === app.subscriptionsEpoch;
    const flushing = app.flushSavedQueue({ rpc: async () => { await g.promise; return { data: rev, error: null }; } }, 'u', 1);
    await tick(); app.authUserId = 'b'; app.subscriptionsEpoch = 2; setLocalOwner('b');
    storeSavedQueue('b', new Map([['school/1', { saved: false, rev: 1, base: 7 }]]));
    storeSavedVersions('b', new Map([['school/1', 7]]));
    app.savedTouched.add('school/1');
    g.open(); await flushing;
    assert.equal(loadSavedQueue('u').size, 0);
    assert.equal(loadSavedQueue('b').get('school/1').base, 7);
    assert.equal(loadSavedVersions('b').get('school/1'), 7);
    assert.equal(app.savedTouched.has('school/1'), true);
    assert.equal(loadSavedVersions('u').get('school/1'), rev ?? undefined);
    assert.equal(app.savedRevApplied?.get('b|school/1'), undefined);
  }
});

test('saved observations merge on complete pulls even if reads are incomplete; incomplete saved pulls record nothing', async () => {
  for (const complete of [true, false]) {
    mem.clear(); storeSavedVersions('u', new Map([['old', 4]]));
    const { app } = make({ rows: {}, load: async () => ({
      savedIds: new Set(['school/1']), savedVersions: new Map([['school/1', 0]]), savedComplete: complete,
      read: { v: 2, entries: {} }, readComplete: false,
    }) });
    await app.pullReads();
    assert.equal(loadSavedVersions('u').get('school/1'), complete ? 0 : undefined);
    assert.equal(loadSavedVersions('u').get('old'), 4);
  }
});

test('tombstone observations are stored only for the originating account', async () => {
  const { app } = make({ rows: {}, tombstonesFn: async () => ({ found: new Set(['school/1']), unchecked: new Set(), versions: new Map([['school/1', 5]]) }) });
  app.saved = [savedItem('school/1')];
  await app.pullReads();
  assert.equal(loadSavedVersions('u').get('school/1'), 5);
});

test('toggleSave captures first observed baseline, including zero or unknown, and never replaces a queued baseline', () => {
  for (const initial of [undefined, 0, 3]) {
    mem.clear();
    if (initial !== undefined) storeSavedVersions('u', new Map([['school/1', initial]]));
    const { app } = make({ rows: {} });
    Object.assign(app, { saveCounts: new Map(), saveCountTouched: new Set(), savedOrder: [], opportunitiesStatus: 'unavailable',
      mates: () => [], showToast: () => {}, uploadStates: () => {} });
    const notice = app.notices[0];
    app.toggleSave(notice);
    assert.equal(loadSavedQueue('u').get(notice.id).base, initial);
    const first = loadSavedQueue('u').get(notice.id).rev;
    storeSavedVersions('u', new Map([['school/1', 9]]));
    app.toggleSave(notice);
    assert.equal(loadSavedQueue('u').get(notice.id).base, initial, 'subsequent toggle preserves unknown/zero/positive first base');
    assert.equal(loadSavedQueue('u').get(notice.id).saved, false);
    assert.ok(loadSavedQueue('u').get(notice.id).rev > first);
  }
});

test('the next pull follows server state after a saved CAS conflict without reviving the rejected save', async () => {
  storeSavedBaseline('u', []);
  storeSavedVersions('u', new Map([['school/1', 1]]));
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 1, base: 1 }]]));
  const { app } = make({ rows: {}, tombstonesFn: async () => ({ found: new Set(['school/1']), unchecked: new Set(), versions: new Map([['school/1', 2]]) }) });
  app.saved = [savedItem('school/1')]; app.savedTouched.add('school/1');
  await app.flushSavedQueue({ rpc: async () => ({ data: null, error: null }) }, 'u', 1);
  assert.deepEqual([...loadSavedBaseline('u')], []);
  assert.equal(loadSavedVersions('u').get('school/1'), 1);
  await app.pullReads();
  assert.deepEqual(app.saved.map((item) => item.id), []);
  assert.equal(loadSavedVersions('u').get('school/1'), 2);
});

test('a late saved-list observation never lowers a version already applied or observed in this account', async () => {
  storeSavedVersions('u', new Map([['school/1', 5]]));
  const { app } = make({ rows: {}, load: async () => ({ savedIds: new Set(['school/1']), savedVersions: new Map([['school/1', 3]]), savedComplete: true, read: { v: 2, entries: {} } }) });
  await app.pullReads();
  assert.equal(loadSavedVersions('u').get('school/1'), 5);
});

test('a restarted tab still knows its own applied unsave, so the queued re-save of the same base is not rejected', async () => {
  storeSavedVersions('u', new Map([['school/1', 1]]));
  storeSavedQueue('u', new Map([['school/1', { saved: false, rev: 1, base: 1 }]]));
  let serverRev = 1; const sent = [];
  const client = { rpc: async (_n, args) => { sent.push(args); if (args.p_expected_rev < serverRev) return { data: null, error: null }; return { data: ++serverRev, error: null }; } };
  const { app } = make({ rows: {} });
  await app.flushSavedQueue(client, 'u', 1);
  assert.deepEqual(loadSavedApplied('u').get('school/1'), 2);
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 2, base: 1 }]]));
  const { app: restarted } = make({ rows: {} });   // 다른 탭·재시작: 탭 메모리 없음
  assert.equal(restarted.savedRevApplied, undefined);
  await restarted.flushSavedQueue(client, 'u', 1);
  assert.equal(sent.at(-1).p_expected_rev, 2);
  assert.equal(sent.at(-1).p_saved, true);
  assert.equal(serverRev, 3);
  assert.equal(loadSavedQueue('u').size, 0);
});

test('a higher server version written by another device (not in applied) still rejects the stale change', async () => {
  storeSavedVersions('u', new Map([['school/1', 5]]));   // 관측만 있고 applied에는 없다
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 2, base: 1 }]]));
  const sent = [];
  const client = { rpc: async (_n, args) => { sent.push(args); return args.p_expected_rev < 6 ? { data: null, error: null } : { data: 7, error: null }; } };
  const { app } = make({ rows: {} });
  await app.flushSavedQueue(client, 'u', 1);
  assert.equal(sent[0].p_expected_rev, 1, 'observed versions are never used as expected');
  assert.equal(loadSavedQueue('u').size, 0);
  assert.equal(loadSavedApplied('u').get('school/1'), undefined);
});

test('applied versions are per account', async () => {
  storeSavedApplied('other', new Map([['school/1', 9]]));
  storeSavedQueue('u', new Map([['school/1', { saved: true, rev: 1, base: 1 }]]));
  const sent = [];
  const { app } = make({ rows: {} });
  await app.flushSavedQueue({ rpc: async (_n, args) => { sent.push(args); return { data: 2, error: null }; } }, 'u', 1);
  assert.equal(sent[0].p_expected_rev, 1);
  assert.equal(loadSavedApplied('other').get('school/1'), 9);
});

test('a rejected stale unsave of a notice outside the feed brings it back into the saved list on the next pull', async () => {
  storeSavedBaseline('u', ['out/9']);
  storeSavedVersions('u', new Map([['out/9', 1]]));
  storeSavedQueue('u', new Map([['out/9', { saved: false, rev: 1, base: 1 }]]));
  const outside = { id: 'out/9', source_id: 'school', title: 'outside' };
  const asked = [];
  const { app } = make({ rows: {}, load: async () => ({ savedIds: new Set(['out/9']), savedComplete: true, read: { v: 2, entries: {} }, readComplete: true }),
    details: async (_c, ids) => { asked.push(ids); return [outside]; } });
  app.savedTouched.add('out/9');
  await app.flushSavedQueue({ rpc: async () => ({ data: null, error: null }) }, 'u', 1);
  await app.pullReads();
  assert.equal(JSON.stringify(asked), '[["out/9"]]');
  assert.deepEqual(app.saved.map((item) => item.id), ['out/9']);
  assert.equal(loadSavedQueue('u').size, 0, 'the restored save is not re-uploaded as a new change');
});

test('a rejected unsave does not fetch or restore when the server no longer has it saved', async () => {
  storeSavedQueue('u', new Map([['out/9', { saved: false, rev: 1, base: 1 }]]));
  const asked = [];
  const { app } = make({ rows: {}, load: async () => ({ savedIds: new Set(), savedComplete: true, read: { v: 2, entries: {} }, readComplete: true }),
    details: async (_c, ids) => { asked.push(ids); return []; } });
  await app.flushSavedQueue({ rpc: async () => ({ data: null, error: null }) }, 'u', 1);
  await app.pullReads();
  assert.equal(asked.length, 0);
  assert.deepEqual(app.saved, []);
});

test('restore mark survives a pull whose protection blocks the restore, and applies on the next pull', async () => {
  storeSavedBaseline('u', ['out/9']);
  storeSavedVersions('u', new Map([['out/9', 1]]));
  storeSavedQueue('u', new Map([['out/9', { saved: false, rev: 1, base: 1 }]]));
  const outside = { id: 'out/9', source_id: 'school', title: 'outside' };
  let release; const gate = new Promise((r) => { release = r; });
  const { app } = make({ rows: {}, load: async () => { await gate; return { savedIds: new Set(['out/9']), savedComplete: true, read: { v: 2, entries: {} }, readComplete: true }; },
    details: async () => [outside] });
  app.savedTouched.add('out/9');
  const pulling = app.pullReads();   // 시작 당시 대기 중인 해제가 보호된다
  await new Promise((r) => setTimeout(r, 0));
  await app.flushSavedQueue({ rpc: async () => ({ data: null, error: null }) }, 'u', 1);   // 조회 도중 거절
  release(); await pulling;
  assert.deepEqual(app.saved.map((i) => i.id), [], 'blocked by startProtect');
  assert.equal(app.savedRestoreWanted.has('u|out/9'), true);
  app.readPulledAt = 0;
  await app.pullReads();
  assert.deepEqual(app.saved.map((i) => i.id), ['out/9']);
  assert.equal(app.savedRestoreWanted.has('u|out/9'), false);
});

test('applied cap drops the least recently used keys, never a just-updated or queued one', () => {
  const m = new Map(); for (let i = 0; i < 3000; i++) m.set(`n/${i}`, 1);
  storeSavedApplied('u', m);
  storeSavedQueue('u', new Map([['n/0', { saved: true, rev: 1, base: 1 }]]));
  const loaded = loadSavedApplied('u');
  loaded.delete('n/1'); loaded.set('n/1', 9);   // 갱신 = 맨 뒤로
  loaded.set('n/new', 2);
  storeSavedApplied('u', loaded);
  const after = loadSavedApplied('u');
  assert.equal(after.size, 3000);
  assert.equal(after.get('n/1'), 9);
  assert.equal(after.get('n/new'), 2);
  assert.equal(after.get('n/0'), 1, 'queued key is protected');
  assert.equal(after.has('n/2'), false, 'oldest unprotected key dropped');
});

test('manual refresh pulls new saves from another device even outside the feed and inside the automatic cooldown', async () => {
  const { app } = make({ rows: { 'school/1': 500 }, savedIds: new Set(['out/9']),
    details: async () => [{ id: 'out/9', source_id: 'school', title: 'shared' }] });
  app.readPulledAt = Date.now();
  await app.pullReads(true);
  assert.deepEqual(app.saved.map(item => item.id), ['out/9']);
  assert.ok(app.read.includes('school/1'));
});

for (const switched of [false, true]) test('manual refresh during an automatic pull waits and rechecks only the same account, switch=' + switched, async () => {
  const held = gate();
  let calls = 0;
  const { app } = make({ load: async () => {
    if (++calls === 1) await held.promise;
    return { savedIds: new Set(calls === 1 ? [] : ['school/1']), savedComplete: true, read: { v: 2, entries: {} }, readComplete: true };
  } });
  const auto = app.pullReads();
  const manual = app.pullReads(true);
  await tick();
  assert.equal(calls, 1);
  if (switched) { app.subscriptionsEpoch++; app.authUserId = 'b'; }
  held.open();
  await Promise.all([auto, manual]);
  assert.equal(calls, switched ? 1 : 2);
  assert.deepEqual(app.saved.map(item => item.id), switched ? [] : ['school/1']);
});
