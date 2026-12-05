import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARD_REQUEST_NOTICE_MS, listBoardRequests, markBoardRequestsSeen, submitBoardRequest, unseenAddedBoardRequests } from '../src/shared-board-requests.ts';

test('a changed session cannot submit a board request for the old account', async () => {
  let called = false;
  const client = { auth: { getSession: async () => ({ data: { session: { user: { id: 'b' } } }, error: null }) },
    rpc: async () => { called = true; return { error: null }; } };
  assert.deepEqual(await submitBoardRequest(client, 'a', '공지', 'https://www.skku.edu/a.do'), { status: 'error' });
  assert.equal(called, false);
});

test('submission binds the expected account for the database check', async () => {
  let sent;
  const client = { auth: { getSession: async () => ({ data: { session: { user: { id: 'a' } } }, error: null }) },
    rpc: async (name, args) => { sent = { name, args }; return { data: 'r1', error: null }; } };
  assert.deepEqual(await submitBoardRequest(client, 'a', '공지', 'https://www.skku.edu/a.do'), { status: 'ok', id: 'r1' });
  assert.deepEqual(sent, { name: 'submit_shared_board', args: { expected_user: 'a', request_name: '공지', request_url: 'https://www.skku.edu/a.do' } });
});

test('a delayed response from a previous session is discarded', async () => {
  let current = 'a';
  const query = { select: () => query, eq: () => query, order: () => query,
    limit: async () => { current = 'b'; return { data: [{ id: 'r', name: '공지', status: 'added' }], error: null }; } };
  const client = { auth: { getSession: async () => ({ data: { session: { user: { id: current } } }, error: null }) },
    from: () => query };
  assert.equal(await listBoardRequests(client, 'a'), null);
});

const now = Date.parse('2026-12-05T09:00:00Z');
const added = { id: 'request', name: '새 게시판', status: 'added', source_id: 'board', processed_at: new Date(now).toISOString() };

function mockStorage(t, descriptor) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, ...descriptor });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

test('the entry notice only includes added boards processed within the last 14 days', (t) => {
  mockStorage(t, { value: { getItem: () => null } });
  const cutoff = now - BOARD_REQUEST_NOTICE_MS;
  const rows = [added,
    { ...added, id: 'cutoff', processed_at: new Date(cutoff).toISOString() },
    { ...added, id: 'too-old', processed_at: new Date(cutoff - 1).toISOString() },
    { ...added, id: 'future', processed_at: new Date(now + 1).toISOString() },
    { ...added, status: 'pending' }, { ...added, status: 'review' }, { ...added, status: 'failed' },
    { ...added, source_id: null }, { ...added, processed_at: null }, { ...added, processed_at: 'invalid' },
  ];
  assert.deepEqual(unseenAddedBoardRequests('a', rows, now).map(({ id }) => id), ['request', 'cutoff']);
});

test('seen board requests are scoped to the user and read back from storage', (t) => {
  const storage = new Map([['platform:board-request-seen:account-a:previously-seen', '1']]);
  mockStorage(t, { value: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
  const rows = [added, { ...added, id: 'previously-seen' }];
  assert.deepEqual(unseenAddedBoardRequests('account-a', rows, now), [added]);
  markBoardRequestsSeen('account-a', [added]);
  assert.equal(storage.get('platform:board-request-seen:account-a:request'), '1');
  assert.deepEqual(unseenAddedBoardRequests('account-a', rows, now), []);
  assert.deepEqual(unseenAddedBoardRequests('account-b', rows, now), rows);
});

test('the notice stays quiet when localStorage cannot be read or written', (t) => {
  const failure = () => { throw new Error('storage unavailable'); };
  mockStorage(t, { get: failure });
  assert.deepEqual(unseenAddedBoardRequests('no-storage', [added], now), []);
  assert.doesNotThrow(() => markBoardRequestsSeen('no-storage', [added]));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: failure } });
  assert.deepEqual(unseenAddedBoardRequests('read-only', [added], now), [added]);
  assert.doesNotThrow(() => markBoardRequestsSeen('read-only', [added]));
  assert.deepEqual(unseenAddedBoardRequests('read-only', [added], now), []);
});
