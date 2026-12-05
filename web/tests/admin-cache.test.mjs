import assert from 'node:assert/strict';
import test from 'node:test';
import { openAdminStore, peekAdminStore } from '../src/admin/admin-cache.ts';
import { clearAdminCache, cacheKey } from '../src/admin/admin-cache-clear.ts';

const saved = (userId) => ({ version: 2, userId, entries: {
  'admin_overview|{}': { at: Date.now(), value: { users_total: 42 } },
  'users|1': { at: Date.now(), value: [{ email: 'a@example.com' }] },   // 허용 목록 밖: 읽지 않는다
} });
const memoryIo = (rows = new Map(), gate) => ({
  get: async (key) => { if (gate) await gate; return rows.get(key); },
  set: async (key, value) => { rows.set(key, value); },
  del: async (key) => { rows.delete(key); },
});

test('reads only aggregate entries and marks them as read from disk', async () => {
  const rows = new Map([[cacheKey('u1'), saved('u1')]]);
  const store = await openAdminStore('u1', memoryIo(rows));
  assert.equal(store.read('admin_overview|{}')?.value.users_total, 42);
  assert.equal(store.read('admin_overview|{}')?.disk, true);
  assert.equal(store.read('users|1'), undefined);
  await clearAdminCache('u1', memoryIo(rows));
});

test('another account never reads the stored data of this one', async () => {
  const rows = new Map([[cacheKey('u2'), saved('u3')]]);   // 키는 u2인데 안의 계정 ID가 다르면 버린다
  const store = await openAdminStore('u2', memoryIo(rows));
  assert.equal(store.read('admin_overview|{}'), undefined);
  await clearAdminCache('u2', memoryIo(rows));
});

test('a read that finishes after clearAdminCache is not registered or used', async () => {
  const rows = new Map([[cacheKey('u4'), saved('u4')]]);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const io = memoryIo(rows, gate);
  const opening = openAdminStore('u4', io);        // 읽는 중
  await clearAdminCache('u4', memoryIo(rows));     // 로그아웃·계정 전환
  release();
  const store = await opening;
  assert.equal(peekAdminStore('u4'), undefined, 'must not register stale data');
  assert.equal(store.read('admin_overview|{}'), undefined, 'must not serve stale data');
  store.write('admin_overview|{}', { users_total: 1 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(rows.has(cacheKey('u4')), false, 'must not write back after clear');
  const next = await openAdminStore('u4', memoryIo(new Map()));   // 이후 새로 여는 것은 정상
  assert.equal(next.read('admin_overview|{}'), undefined);
  await clearAdminCache('u4', memoryIo(rows));
});
