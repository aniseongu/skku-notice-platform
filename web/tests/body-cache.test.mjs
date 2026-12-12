import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBodyCache, saveBodyCache, clearBodyCache, mergeBodySnapshot } from '../src/body-cache.ts';

const notice = (id = 'board/1', changed_at = null) => ({ id, changed_at });
const body = (id = 'board/1', fetched_at = '2026-12-12T01:00:00Z') => ({
  version: 1, id, summary: 'summary', body: 'public body', body_status: 'ready',
  attachments: [{ name: 'file', url: 'https://example.com/file' }], fetched_at,
});
const current = () => true;
function deferred() {
  let resolve;
  return { promise: new Promise((done) => { resolve = done; }), resolve: () => resolve() };
}
function fakeStore() {
  const data = new Map();
  const reads = [];
  let queue = Promise.resolve();
  return {
    data, reads, beforeRead: null, beforeMutation: null,
    async get(key) {
      reads.push(key);
      const value = structuredClone(data.get(key));
      await this.beforeRead?.();
      return value;
    },
    mutate(indexKey, bodyKey, change) {
      const result = queue.then(async () => {
        await this.beforeMutation?.();
        const mutation = change(structuredClone(data.get(indexKey)), structuredClone(data.get(bodyKey)));
        const next = new Map(data);
        for (const key of mutation.remove ?? []) next.delete(key);
        for (const [key, value] of mutation.put ?? []) next.set(key, structuredClone(value));
        data.clear();
        for (const [key, value] of next) data.set(key, value);
      });
      queue = result.catch(() => {});
      return result;
    },
  };
}

test('persists one body per account and clears only the selected account', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), body(), current, store);
  assert.equal(await loadBodyCache('b', notice(), current, store), null);
  await saveBodyCache('b', notice(), { ...body(), body: 'other account' }, current, store);
  assert.equal((await loadBodyCache('a', notice(), current, store)).body, 'public body');
  await clearBodyCache('a', store);
  assert.equal(await loadBodyCache('a', notice(), current, store), null);
  assert.equal((await loadBodyCache('b', notice(), current, store)).body, 'other account');
});

test('account and notice key delimiters cannot collide', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice('b:body:c'), body('b:body:c'), current, store);
  assert.equal(await loadBodyCache('a:body:b', notice('c'), current, store), null);
});

test('changed notices and mismatched response ids are misses', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), body(), current, store);
  assert.equal(await loadBodyCache('a', notice('board/1', 'new'), current, store), null);
  await saveBodyCache('a', notice('wrong'), body(), current, store);
  assert.equal(await loadBodyCache('a', notice('wrong'), current, store), null);
});

test('expires at thirty minutes and ignores future timestamps', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), body(), current, store);
  const entry = [...store.data.values()].find((value) => value?.body);
  entry.savedAt = Date.now() - 30 * 60 * 1000;
  assert.equal(await loadBodyCache('a', notice(), current, store), null);
  entry.savedAt = Date.now() + 60_000;
  assert.equal(await loadBodyCache('a', notice(), current, store), null);
});

test('caps forty bodies and reads only the requested body record', async () => {
  const store = fakeStore();
  for (let i = 0; i < 45; i++) await saveBodyCache('a', notice(String(i)), body(String(i)), current, store);
  assert.equal(store.data.size, 41); // One small index and forty individual bodies.
  assert.equal(await loadBodyCache('a', notice('0'), current, store), null);
  store.reads.length = 0;
  assert.equal((await loadBodyCache('a', notice('44'), current, store)).id, '44');
  assert.equal(store.reads.length, 1);
  assert.match(store.reads[0], /body:44$/);
});

test('expired bodies are pruned in the same write that adds a new body', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), body(), current, store);
  const index = [...store.data.values()].find(Array.isArray);
  index[0].savedAt = Date.now() - 31 * 60 * 1000;
  await saveBodyCache('a', notice('new'), body('new'), current, store);
  assert.equal(store.data.size, 2);
  assert.equal(await loadBodyCache('a', notice(), current, store), null);
});

test('does not persist null, failed, empty or oversized body responses', async () => {
  const store = fakeStore();
  for (const value of [null, { ...body(), body_status: 'unavailable' }, { ...body(), body_status: 'retrying' },
    { ...body(), body: null }, { ...body(), body: '한'.repeat(200_000) }, { ...body(), fetched_at: 'invalid' }]) {
    await saveBodyCache('a', notice(), value, current, store);
  }
  assert.equal(store.data.size, 0);
});

test('image-only bodies are cached and arbitrary extra properties are excluded', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), { ...body(), body: null, images: ['https://example.com/a.png'],
    ocr_text: ['recognized'], translation: { title: 't', body: 'b', extra: 'excluded' }, extra: 'excluded' }, current, store);
  const cached = await loadBodyCache('a', notice(), current, store);
  assert.deepEqual(cached.images, ['https://example.com/a.png']);
  assert.deepEqual(cached.ocr_text, ['recognized']);
  assert.equal(JSON.stringify([...store.data.values()]).includes('excluded'), false);
});

test('anonymous and stale requests perform no storage operations', async () => {
  const store = fakeStore();
  for (const userId of ['', '   ']) {
    await saveBodyCache(userId, notice(), body(), current, store);
    assert.equal(await loadBodyCache(userId, notice(), current, store), null);
    await clearBodyCache(userId, store);
  }
  await saveBodyCache('a', notice(), body(), () => false, store);
  assert.equal(await loadBodyCache('a', notice(), () => false, store), null);
  assert.equal(store.data.size, 0);
  assert.equal(store.reads.length, 0);
});

test('account change while reading discards the delayed body', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), body(), current, store);
  const gate = deferred();
  let active = true;
  store.beforeRead = () => gate.promise;
  const result = loadBodyCache('a', notice(), () => active, store);
  active = false;
  gate.resolve();
  assert.equal(await result, null);
});

test('account change before the write transaction prevents persistence', async () => {
  const store = fakeStore();
  const gate = deferred();
  let active = true;
  store.beforeMutation = () => gate.promise;
  const write = saveBodyCache('a', notice(), body(), () => active, store);
  active = false;
  gate.resolve();
  await write;
  assert.equal(store.data.size, 0);
});

test('clear invalidates pending reads and writes even when their caller remains current', async () => {
  const store = fakeStore();
  await saveBodyCache('a', notice(), body(), current, store);
  const gate = deferred();
  store.beforeRead = () => gate.promise;
  store.beforeMutation = () => gate.promise;
  const read = loadBodyCache('a', notice(), current, store);
  const write = saveBodyCache('a', notice('new'), body('new'), current, store);
  const clear = clearBodyCache('a', store);
  gate.resolve();
  await Promise.all([write, clear]);
  assert.equal(await read, null);
  assert.equal(store.data.size, 0);
});

test('a delayed older server snapshot cannot overwrite the newer cached body', async () => {
  const store = fakeStore();
  await Promise.all([
    saveBodyCache('a', notice(), { ...body(), body: 'new', fetched_at: '2026-12-12T02:00:00Z' }, current, store),
    saveBodyCache('a', notice(), { ...body(), body: 'old' }, current, store),
    saveBodyCache('a', notice(), { ...body(), body: 'undated', fetched_at: null }, current, store),
  ]);
  assert.equal((await loadBodyCache('a', notice(), current, store)).body, 'new');
});

test('blocked storage and quota failures fall back quietly', async () => {
  const store = { get: async () => { throw Error('blocked'); }, mutate: async () => { throw Error('quota'); } };
  assert.equal(await loadBodyCache('a', notice(), current, store), null);
  await saveBodyCache('a', notice(), body(), current, store);
  await clearBodyCache('a', store);
  // No IndexedDB exists in Node; exercise the actual default-store fallback too.
  assert.equal(await loadBodyCache('a', notice(), current), null);
  await saveBodyCache('a', notice(), body(), current);
  await clearBodyCache('a');
});


test('snapshot merging preserves same-version OCR but never reuses it for a changed body or images', () => {
  const old = { ...body(), body_html: '<p>body</p>', images: ['https://example.com/a'], ocr_text: ['OCR'] };
  assert.deepEqual(mergeBodySnapshot(old, { ...old, ocr_text: [] }).ocr_text, ['OCR']);
  for (const newer of [{ ...old, fetched_at: '2026-12-12T03:00:00Z', ocr_text: [] }, { ...old, body: 'changed', ocr_text: [] }, { ...old, images: [], ocr_text: [] }]) {
    assert.deepEqual(mergeBodySnapshot(old, newer).ocr_text, []);
  }
});

test('an equal-version response without OCR cannot erase the completed disk snapshot', async () => {
  const store = fakeStore();
  const complete = { ...body(), ocr_text: ['complete OCR'], images: ['https://example.com/a'] };
  await saveBodyCache('a', notice(), complete, current, store);
  await saveBodyCache('a', notice(), { ...complete, ocr_text: [] }, current, store);
  assert.deepEqual((await loadBodyCache('a', notice(), current, store)).ocr_text, ['complete OCR']);
  await saveBodyCache('a', notice('board/1', 'new-version'), { ...complete, ocr_text: [] }, current, store);
  assert.deepEqual((await loadBodyCache('a', notice('board/1', 'new-version'), current, store)).ocr_text, []);
});
