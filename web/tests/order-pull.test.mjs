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

function make({ boardLoad, board = [], saved = [], boardRead = read([]), savedRead = read([]), rpc, kindsLoad, saveKind, boardSave } = {}) {
  const run = { boardSaves: [], savedSaves: [], rpcCalls: [], toasts: [] };
  const Controller = new vm.Script(code).runInNewContext({ isRestricted: () => false, restriction: { probe() {}, blocked: () => false },
    JSON, Date, BOARD_ORDER_LIMIT: 200, SAVED_ORDER_LIMIT: 200, OrderRpcMissing,
    authClient: {}, decideOrder, decideOrderToken, loadOrderSync, markOrderPending, settleOrderUpload, storeOrderSync, pullDue, runPullSteps,
    parseBoardOrder: (x) => x, parseSavedOrder: (x) => x,
    loadBoardOrderPreference: boardLoad ?? (async () => boardRead),
    loadSavedOrderPreference: async () => savedRead,
    saveBoardOrderPreference: boardSave ?? (async (_c, _u, order) => { run.boardSaves.push(order); }),
    sessionIs: async (_c, id) => id === app.authUserId,
    syncOrderPreference: async (_c, kind, order, expected) => { run.rpcCalls.push([kind, order, expected]); return rpc ? rpc(kind, order, expected, run.rpcCalls.length) : { applied: true, order, token: `t${run.rpcCalls.length}` }; },
    remember: () => {},
    loadQuestionRepliesPreference: async () => true, loadTeamActivityPreference: async () => true,
    loadNotifyKindsPreference: kindsLoad ?? (async () => ({ a: true })),
    saveNotifyKindPreference: saveKind ?? (async () => {}),
    loadSubscriptions: async () => [], loadKeywordsPreference: async () => null, loadProfile: async () => null,
  });
  const app = Object.assign(new Controller(), {
    authUserId: 'u', subscriptionsEpoch: 1, boardOrder: board, savedOrder: saved, boardOrderAccount: true, savedOrderAccount: true,
    boardOrderChain: Promise.resolve(), savedOrderChain: Promise.resolve(), boardOrderStatus: '', savedOrderStatus: '', orderTokens: {}, orderWriteSeq: {}, orderQueued: {}, orderCancelled: {}, showToast: (m) => run.toasts.push(m),
    isCurrentAccount: (id, epoch) => id === app.authUserId && epoch === 1, recordSetting() {},
    persistSavedOrder: async (_u, order) => { run.savedSaves.push(order); },
    accountDataLoaded: true, stateSyncedEpoch: 1, accountPulledAt: 0, accountPulling: false, devicesBusy: false, reordering: false, notifyPrefRev: 0,
    subscriptionsLoading: false, preferencesLoading: false, preferencesUnavailable: false, profileStatus: 'idle', byokBusy: false, profile: {}, settingsSection: null,
    opportunitiesStatus: 'idle', opportunitiesLoading: false, subscriptions: [], keywords: [], keyword: null,
    questionReplies: true, teamActivity: true, notifyKinds: { a: true },
    clubDir: { status: 'idle', follows: new Set(), followBusy: new Set() }, clubApi: { loadFollows: async () => [] },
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

const clubs = (follows, busy = []) => ({ status: 'ready', follows: new Set(follows), followBusy: new Set(busy) });

test('the re-fetch applies club follows changed on another device', async () => {
  mem.clear(); const { app } = make();
  app.clubDir = clubs([1]); app.clubApi = { loadFollows: async () => [1, 2] };
  await app.pullAccountData();
  assert.deepEqual([...app.clubDir.follows], [1, 2]);
});

test('the re-fetch never overwrites a club follow being saved, or applies another account result', async () => {
  mem.clear();
  let release; const hold = new Promise((r) => { release = r; });
  const slow = () => ({ loadFollows: async () => { await hold; return [9]; } });
  const saving = make(); saving.app.clubDir = clubs([1], [1]); saving.app.clubApi = { loadFollows: async () => { throw new Error('asked while saving'); } };
  await saving.app.pullAccountData();
  assert.deepEqual([...saving.app.clubDir.follows], [1]);
  const raced = make(), switched = make();
  raced.app.clubDir = clubs([1]); raced.app.clubApi = slow();
  switched.app.clubDir = clubs([1]); switched.app.clubApi = slow();
  const both = [raced.app.pullAccountData(), switched.app.pullAccountData()];
  await new Promise((r) => setTimeout(r, 0));
  raced.app.clubDir = clubs([1, 2], [2]);      // 조회 중에 이 기기에서 켰다
  switched.app.authUserId = 'other';           // 조회 중에 계정이 바뀌었다
  release(); await Promise.all(both);
  assert.deepEqual([...raced.app.clubDir.follows], [1, 2]);
  assert.deepEqual([...switched.app.clubDir.follows], [1]);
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

const gate2 = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('an order upload waiting in the chain never goes out under another account', async () => {
  mem.clear();
  const first = gate2();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1'), rpc: async (_k, order, _e, n) => { if (n === 1) await first.promise; return { applied: true, order, token: `t${n}` }; } });
  await app.refreshBoardOrder('u', 1);
  app.setBoardOrder(['one']);               // 첫 요청이 응답을 기다리는 중
  await flush();
  app.setBoardOrder(['two']);               // 체인에서 대기
  app.authUserId = 'b';                     // 계정 전환
  first.open(); await app.boardOrderChain;
  assert.equal(run.rpcCalls.length, 1, 'the waiting request must not be sent for the new account');
});

test('a rejected write cancels the waiting request, keeps the newer edit and does not overwrite the screen', async () => {
  mem.clear();
  const first = gate2();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1'), rpc: async (_k, _o, _e, n) => { if (n === 1) { await first.promise; return { applied: false, order: ['server'], token: 'T9' }; } return { applied: true, order: ['two'], token: 'T10' }; } });
  await app.refreshBoardOrder('u', 1);
  app.setBoardOrder(['one']); await flush();
  app.setBoardOrder(['two']);
  first.open(); await app.boardOrderChain;
  assert.equal(run.rpcCalls.length, 1, 'the waiting payload is not re-sent with the fresh token');
  assert.deepEqual(app.boardOrder, ['two'], 'the newer edit stays on screen');
  const state = loadOrderSync('u', 'board');
  assert.deepEqual(state.pending?.order, ['two']);
  assert.equal(state.token, 'T9');
  assert.deepEqual(run.toasts, []);
});

test('a rejected write with no newer edit adopts the server order and says so', async () => {
  mem.clear();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1'), rpc: async () => ({ applied: false, order: ['server'], token: 'T9' }) });
  await app.refreshBoardOrder('u', 1);
  app.setBoardOrder(['one']); await app.boardOrderChain;
  assert.deepEqual(app.boardOrder, ['server']);
  assert.deepEqual(run.toasts, ['다른 기기에서 바꾼 순서를 따랐습니다']);
});

test('a late read that started before a successful save does not roll the order or token back', async () => {
  mem.clear();
  const slow = gate2();
  const { app } = make({ board: [], boardLoad: async () => { await slow.promise; return tok(['a'], 'T1'); } });
  app.orderTokens.board = true; storeOrderSync('u', 'board', { synced: true, token: 'T1', pending: null });
  const refreshing = app.refreshBoardOrder('u', 1);
  await flush();
  app.setBoardOrder(['mine']); await app.boardOrderChain;   // 저장 성공 -> 토큰이 앞으로 간다
  assert.equal(loadOrderSync('u', 'board').token, 't1');
  slow.open(); await refreshing;
  assert.deepEqual(app.boardOrder, ['mine']);
  assert.equal(loadOrderSync('u', 'board').token, 't1');
});

test('an edit made before the first server read is recorded and uploaded once the read shows the server supports it', async () => {
  mem.clear();
  const { app, run } = make({ board: [], boardRead: tok(['a'], 'T1') });
  app.boardOrderAccount = false;   // 아직 서버 지원 여부를 모른다
  app.setBoardOrder(['early']);
  assert.deepEqual(loadOrderSync('u', 'board').pending?.order, ['early']);
  await app.refreshBoardOrder('u', 1); await app.boardOrderChain;
  assert.deepEqual(app.boardOrder, ['early']);
  assert.deepEqual(run.rpcCalls, [['board', ['early'], 'T1']]);
});
