import assert from 'node:assert/strict';
import test from 'node:test';
import { decideOrder, decideOrderToken, loadOrderSync, markOrderPending, settleOrderUpload } from '../src/order-sync.ts';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
const fresh = { synced: false, pending: null };

test('server value is authoritative once it exists', () => {
  assert.deepEqual(decideOrder(['a', 'b'], ['b'], fresh), { action: 'adopt', order: ['a', 'b'] });
  assert.deepEqual(decideOrder(['a'], ['a'], fresh), { action: 'keep' });
});

test('an empty server clears a device that already synced, but seeds the server on the very first sync', () => {
  assert.deepEqual(decideOrder([], ['x'], { synced: true, pending: null }), { action: 'adopt', order: [] });
  assert.deepEqual(decideOrder([], ['x'], fresh), { action: 'upload', order: ['x'], rev: null });
  assert.deepEqual(decideOrder([], [], fresh), { action: 'keep' });
});

test('an unuploaded local change beats the server, including a local clear', () => {
  const pending = { order: [], rev: 3 };
  assert.deepEqual(decideOrder(['a'], ['a'], { synced: true, pending }), { action: 'upload', order: [], rev: 3 });
});

test('pending is stored per account and only the matching revision is settled', () => {
  mem.clear();
  const r1 = markOrderPending('a', 'board', ['x']);
  const r2 = markOrderPending('a', 'board', ['y']);
  settleOrderUpload('a', 'board', r1);
  assert.deepEqual(loadOrderSync('a', 'board').pending?.order, ['y']);
  assert.equal(loadOrderSync('a', 'board').synced, true);
  settleOrderUpload('a', 'board', r2);
  assert.equal(loadOrderSync('a', 'board').pending, null);
  assert.deepEqual(loadOrderSync('b', 'board'), { synced: false, pending: null });
  mem.set('platform:user:a:order-sync-saved', '{bad');
  assert.deepEqual(loadOrderSync('a', 'saved'), { synced: false, pending: null });
});

test('token decisions: [] is authoritative, null is unset, a stale pending change loses', () => {
  const none = { synced: true, token: 'T1', pending: null };
  assert.deepEqual(decideOrderToken({ order: [], token: 'T2' }, ['x'], none), { action: 'adopt', order: [], conflict: false });
  assert.deepEqual(decideOrderToken({ order: null, token: null }, ['x'], { synced: false, pending: null }), { action: 'upload', order: ['x'], rev: null, expected: null });
  assert.deepEqual(decideOrderToken({ order: null, token: null }, [], { synced: false, pending: null }), { action: 'keep' });
  assert.deepEqual(decideOrderToken({ order: ['a'], token: 'T1' }, ['a'], none), { action: 'keep' });
  const pending = { synced: true, token: 'T1', pending: { order: ['p'], rev: 2 } };
  assert.deepEqual(decideOrderToken({ order: ['a'], token: 'T1' }, ['p'], pending), { action: 'upload', order: ['p'], rev: 2, expected: 'T1' });
  assert.deepEqual(decideOrderToken({ order: ['a'], token: 'T2' }, ['p'], pending), { action: 'adopt', order: ['a'], conflict: true });
});

test('order reads keep the token string exactly and fall back when the token columns are missing', async () => {
  const { loadBoardOrderPreference, loadSavedOrderPreference, syncOrderPreference, OrderRpcMissing } = await import('../src/preferences.ts');
  const client = (rows, calls = []) => ({ from: () => ({ select: (cols) => ({ eq: () => ({ maybeSingle: async () => { calls.push(cols); return rows(cols); } }) }) }) });
  const precise = '2026-12-12T10:00:00.123456+00:00';
  const got = await loadSavedOrderPreference(client(() => ({ data: { saved_order: [], saved_order_updated_at: precise }, error: null })), 'u');
  assert.deepEqual({ ...got }, { available: true, order: [], unset: false, token: precise, tokens: true });
  const unset = await loadBoardOrderPreference(client(() => ({ data: { board_order: null, board_order_updated_at: null }, error: null })), 'u');
  assert.equal(unset.unset, true);
  const old = await loadBoardOrderPreference(client((cols) => cols.includes('updated_at') ? { data: null, error: { code: '42703' } } : { data: { board_order: ['a'] }, error: null }), 'u');
  assert.deepEqual({ ...old, order: [...old.order] }, { available: true, order: ['a'], unset: false, token: null, tokens: false });
  const rpc = (result) => ({ rpc: async () => result });
  const res = await syncOrderPreference(rpc({ data: [{ applied: false, order_value: ['z'], order_updated_at: precise }], error: null }), 'board', ['x'], precise);
  assert.deepEqual({ ...res, order: [...res.order] }, { applied: false, order: ['z'], token: precise });
  await assert.rejects(syncOrderPreference(rpc({ data: null, error: { code: 'PGRST202' } }), 'board', [], null), OrderRpcMissing);
});
