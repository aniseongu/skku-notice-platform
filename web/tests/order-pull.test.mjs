import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { decideOrder, decideOrderToken, loadOrderSync, markOrderPending, settleOrderUpload, storeOrderSync } from '../src/order-sync.ts';
import { OrderRpcMissing } from '../src/preferences.ts';
import { pullDue, runPullSteps } from '../src/account-pull.ts';
import { setLocalOwner } from '../src/local-scope.ts';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
setLocalOwner('u');

const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
const names = ['  async refreshBoardOrder(', '  private settleOrder(', '  async refreshSavedOrder(', '  setBoardOrder(', '  setSavedOrder(', '  async pullAccountData(', '  async setNotifyKind(', '  private setOrderLocal(', '  private applyOrderRead(', '  private async writeOrder(', '  private saveOrderToAccount('];
const code = stripTypeScriptTypes(`(class { ${names.map(method).join('\n')} })`);

const read = (order, extra = {}) => ({ available: true, order, unset: false, token: null, tokens: false, ...extra });

function make({ board = [], saved = [], boardRead = read([]), savedRead = read([]), rpc, kindsLoad, saveKind, boardSave } = {}) {
  const run = { boardSaves: [], savedSaves: [], rpcCalls: [] };
  const Controller = new vm.Script(code).runInNewContext({
    JSON, Date, BOARD_ORDER_LIMIT: 200, SAVED_ORDER_LIMIT: 200, OrderRpcMissing,
    authClient: {}, decideOrder, decideOrderToken, loadOrderSync, markOrderPending, settleOrderUpload, storeOrderSync, pullDue, runPullSteps,
    parseBoardOrder: (x) => x, parseSavedOrder: (x) => x,
    loadBoardOrderPreference: async () => boardRead,
    loadSavedOrderPreference: async () => savedRead,
    saveBoardOrderPreference: boardSave ?? (async (_c, _u, order) => { run.boardSaves.push(order); }),
    syncOrderPreference: async (_c, kind, order, expected) => { run.rpcCalls.push([kind, order, expected]); return rpc ? rpc(kind, order, expected) : { applied: true, order, token: `t${run.rpcCalls.length}` }; },
    remember: () => {},
    loadQuestionRepliesPreference: async () => true, loadTeamActivityPreference: async () => true,
    loadNotifyKindsPreference: kindsLoad ?? (async () => ({ a: true })),
    saveNotifyKindPreference: saveKind ?? (async () => {}),
    loadSubscriptions: async () => [], loadKeywordsPreference: async () => null, loadProfile: async () => null,
  });
  const app = Object.assign(new Controller(), {
    authUserId: 'u', subscriptionsEpoch: 1, boardOrder: board, savedOrder: saved, boardOrderAccount: true, savedOrderAccount: true,
    boardOrderChain: Promise.resolve(), savedOrderChain: Promise.resolve(), boardOrderStatus: '', savedOrderStatus: '', orderTokens: {},
    isCurrentAccount: (id, epoch) => id === app.authUserId && epoch === 1, recordSetting() {},
    persistSavedOrder: async (_u, order) => { run.savedSaves.push(order); },
    accountDataLoaded: true, stateSyncedEpoch: 1, accountPulledAt: 0, accountPulling: false, devicesBusy: false, reordering: false, notifyPrefRev: 0,
    subscriptionsLoading: false, preferencesLoading: false, preferencesUnavailable: false, profileStatus: 'idle', byokBusy: false, profile: {}, settingsSection: null,
    opportunitiesStatus: 'idle', opportunitiesLoading: false, subscriptions: [], keywords: [], keyword: null,
    questionReplies: true, teamActivity: true, notifyKinds: { a: true },
  });
  return { app, run };
}

test('an order cleared on another device is not revived by this device', async () => {
  mem.clear(); storeOrderSync('u', 'board', { synced: true, pending: null });
  const { app, run } = make({ board: ['x', 'y'], boardRead: read([]) });
  await app.refreshBoardOrder('u', 1);
  assert.deepEqual(app.boardOrder, []);
  assert.deepEqual(run.boardSaves, []);
});

test('the first sync of a device uploads its local order once, then an empty server means cleared', async () => {
  mem.clear();
  const first = make({ saved: ['n/1'], savedRead: read([]) });
  await first.app.refreshSavedOrder('u', 1);
  await first.app.savedOrderChain; assert.deepEqual(first.run.savedSaves, [['n/1']]);
  assert.equal(loadOrderSync('u', 'saved').synced, true);
  await first.app.refreshSavedOrder('u', 1);   // 이제 서버가 비어 있으면 다른 기기가 비운 것
  assert.deepEqual(first.app.savedOrder, []);
});

test('a change not yet uploaded beats the server and is retried, even a local clear', async () => {
  mem.clear(); storeOrderSync('u', 'board', { synced: true, pending: { order: [], rev: 7 } });
  const { app, run } = make({ board: [], boardRead: read(['a', 'b']) });
  await app.refreshBoardOrder('u', 1);
  await app.boardOrderChain;
  assert.deepEqual(app.boardOrder, []);
  assert.deepEqual(run.boardSaves, [[]]);
  assert.equal(loadOrderSync('u', 'board').pending, null);
});

test('setSavedOrder records the change before uploading so a failed upload survives a reload', async () => {
  mem.clear();
  const { app } = make({ saved: [] });
  app.persistSavedOrder = async () => { throw new Error('offline'); };
  app.setSavedOrder(['n/2']);
  await app.savedOrderChain;
  assert.deepEqual(loadOrderSync('u', 'saved').pending.order, ['n/2']);
  assert.equal(app.savedOrderStatus, 'failed');
});

test('the re-fetch applies another device switch values', async () => {
  mem.clear();
  const { app } = make({ kindsLoad: async () => ({ a: false }) });
  await app.pullAccountData();
  assert.equal(JSON.stringify(app.notifyKinds), JSON.stringify({ a: false }));
});

test('the re-fetch never overwrites a switch being written or rolled back', async () => {
  mem.clear();
  let release; const hold = new Promise((r) => { release = r; });
  const busy = make({ kindsLoad: async () => ({ a: false }) });
  busy.app.devicesBusy = true;   // 쓰는 중이거나 롤백 대기 중
  await busy.app.pullAccountData();
  assert.equal(JSON.stringify(busy.app.notifyKinds), JSON.stringify({ a: true }));
  // 조회 중에 스위치를 쓰고 끝낸 경우: 응답이 늦게 와도 덮지 않는다
  const raced = make({ kindsLoad: async () => { await hold; return { a: false }; }, saveKind: async () => {} });
  const pulling = raced.app.pullAccountData();
  await new Promise((r) => setTimeout(r, 0));
  await raced.app.setNotifyKind('a', true);
  release(); await pulling;
  assert.equal(JSON.stringify(raced.app.notifyKinds), JSON.stringify({ a: true }));
});

const tok = (order, token, extra = {}) => read(order, { tokens: true, token, unset: order === null, ...extra });

test('token server: an empty array is an authoritative clear, null is unset', async () => {
  mem.clear(); storeOrderSync('u', 'board', { synced: true, token: 'T1', pending: null });
  const cleared = make({ board: ['x'], boardRead: tok([], 'T2') });
  await cleared.app.refreshBoardOrder('u', 1);
  assert.deepEqual(cleared.app.boardOrder, []);
  assert.equal(loadOrderSync('u', 'board').token, 'T2');
  mem.clear();
  const unset = make({ board: ['x'], boardRead: tok([], null, { unset: true }) });   // 미설정 + 이 기기에 순서 → 한 번 올림(기대값 null)
  await unset.app.refreshBoardOrder('u', 1); await unset.app.boardOrderChain;
  assert.deepEqual(unset.run.rpcCalls, [['board', ['x'], null]]);
  assert.equal(loadOrderSync('u', 'board').token, 't1');
});

test('token server: a pending change uploads only while the server token is the one this device saw', async () => {
  mem.clear(); storeOrderSync('u', 'saved', { synced: true, token: 'T1', pending: { order: ['n/9'], rev: 4 } });
  const ok = make({ saved: ['n/9'], savedRead: tok(['n/1'], 'T1') });
  await ok.app.refreshSavedOrder('u', 1); await ok.app.savedOrderChain;
  assert.deepEqual(ok.run.rpcCalls, [['saved', ['n/9'], 'T1']]);
  assert.deepEqual(ok.app.savedOrder, ['n/9']);
  assert.equal(loadOrderSync('u', 'saved').pending, null);
  mem.clear(); storeOrderSync('u', 'saved', { synced: true, token: 'T1', pending: { order: ['n/9'], rev: 4 } });
  const conflict = make({ saved: ['n/9'], savedRead: tok(['n/1'], 'T2') });   // 그 사이 다른 기기가 바꿨다
  await conflict.app.refreshSavedOrder('u', 1); await conflict.app.savedOrderChain;
  assert.deepEqual(conflict.run.rpcCalls, []);
  assert.deepEqual(conflict.app.savedOrder, ['n/1']);
  assert.equal(loadOrderSync('u', 'saved').pending, null);
});

test('token server: a rejected write adopts the server value and never re-sends the same payload', async () => {
  mem.clear();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1'),
    rpc: async () => ({ applied: false, order: ['s1', 's2'], token: 'T9' }) });
  await app.refreshBoardOrder('u', 1);
  app.setBoardOrder(['mine']); await app.boardOrderChain;
  assert.deepEqual(app.boardOrder, ['s1', 's2']);
  assert.equal(run.rpcCalls.length, 1);
  assert.deepEqual(loadOrderSync('u', 'board'), { synced: true, token: 'T9', pending: null });
  await app.refreshBoardOrder('u', 1);   // 다음 재조회가 같은 내용을 다시 올리지 않는다
  assert.equal(run.rpcCalls.length, 1);
});

test('token server: writes are serialized, each carrying the token returned by the one before', async () => {
  mem.clear();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1') });
  await app.refreshBoardOrder('u', 1);
  app.setBoardOrder(['x']); app.setBoardOrder(['y']); await app.boardOrderChain;
  assert.deepEqual(run.rpcCalls.map((c) => c[2]), ['T1']);   // 앞 것은 더 새 순서가 있어 건너뛴다
  assert.deepEqual(run.rpcCalls.map((c) => c[1]), [['y']]);
});

test('a missing RPC (migration not applied) falls back to the direct write', async () => {
  mem.clear();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1'), rpc: async () => { throw new OrderRpcMissing(); } });
  await app.refreshBoardOrder('u', 1);
  app.setBoardOrder(['x']); await app.boardOrderChain;
  assert.deepEqual(run.boardSaves, [['x']]);
  assert.equal(loadOrderSync('u', 'board').pending, null);
});

test('an old server without token columns keeps the previous behaviour', async () => {
  mem.clear();
  const { app, run } = make({ board: [], boardRead: read(['a']) });
  await app.refreshBoardOrder('u', 1);
  assert.deepEqual(app.boardOrder, ['a']);
  app.setBoardOrder(['x']); await app.boardOrderChain;
  assert.deepEqual(run.boardSaves, [['x']]);
  assert.equal(run.rpcCalls.length, 0);
});
