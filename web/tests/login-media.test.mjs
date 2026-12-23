import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { watchLoginMedia } from '../src/login-media.ts';

const path = `${'a'.repeat(32)}.pdf`;
const row = { source_url: 'https://sce.skku.edu/a', storage_path: path, kind: 'file', file_name: 'a.pdf' };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
function fake() {
  const listeners = new Set();
  let session = { user: { id: 'a' } };
  const calls = [];
  const states = [];
  const api = {
    query: async () => ({ data: [row], error: null }),
    sign: async () => ({ data: { signedUrl: 'https://storage.example/file?token=short' }, error: null }),
    auth: {
      onAuthStateChange(fn) { listeners.add(fn); return { data: { subscription: { unsubscribe() { listeners.delete(fn); calls.push('unsubscribe'); } } } }; },
      getSession: async () => ({ data: { session } }),
    },
    from(table) { calls.push(table); return { select: () => ({ eq: (_field, id) => { calls.push(id); return api.query(); } }) }; },
    storage: { from(bucket) { return { createSignedUrl: (...args) => { calls.push([bucket, ...args]); return api.sign(); } }; } },
    event(id) { session = id ? { user: { id } } : null; for (const fn of [...listeners]) fn(id ? 'SIGNED_IN' : 'SIGNED_OUT', session); },
    calls, states,
  };
  api.start = () => watchLoginMedia(api, 'sce-notice/1', (value) => states.push(value));
  return api;
}
const settled = async () => { for (let i = 0; i < 4; i++) await delay(2); };

test('signs private paths for one hour and requests attachment download names', async () => {
  const api = fake(); const stop = api.start();
  try {
    await settled();
    assert.equal(api.states.at(-1).urls[row.source_url], 'https://storage.example/file?token=short');
    assert.deepEqual(api.calls.find(Array.isArray), ['login-board-media', path, 3600, { download: 'a.pdf' }]);
  } finally { stop(); }
});

for (const boundary of [null, 'b']) test(`late signing cannot republish after auth boundary ${boundary}`, async () => {
  const api = fake(); const wait = deferred(); api.sign = () => wait.promise;
  const stop = api.start();
  try {
    await settled();
    api.event(boundary);
    assert.deepEqual(Object.keys(api.states.at(-1).urls), []);
    // Leave B's query pending so A's completion cannot be confused with B's state.
    api.query = () => new Promise(() => {});
    wait.resolve({ data: { signedUrl: 'https://storage.example/old-account' }, error: null });
    await settled();
    assert.equal(Object.values(api.states.at(-1).urls).includes('https://storage.example/old-account'), false);
  } finally { stop(); }
});

test('switching during table query prevents even starting a stale signing request', async () => {
  const api = fake(); const wait = deferred(); api.query = () => wait.promise;
  const stop = api.start();
  try {
    await settled(); api.event(null);
    wait.resolve({ data: [row], error: null }); await settled();
    assert.equal(api.calls.some(Array.isArray), false);
  } finally { stop(); }
});

test('late initial getSession cannot overwrite a newer logout event', async () => {
  const api = fake(); const wait = deferred(); api.auth.getSession = () => wait.promise;
  const stop = api.start();
  try {
    api.event(null); wait.resolve({ data: { session: { user: { id: 'a' } } } }); await settled();
    assert.equal(api.calls.some((call) => call === 'platform_notice_media'), false);
    assert.deepEqual(Object.keys(api.states.at(-1).urls), []);
  } finally { stop(); }
});

const flush = async () => { for (let i = 0; i < 30; i++) await null; };
const tick = async (t, ms) => { t.mock.timers.tick(ms); await flush(); };
const signs = (api) => api.calls.filter(Array.isArray).length;

test('failures retry after 30s, 2m and 10m, then stop; success keeps the original link meanwhile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const api = fake(); api.sign = async () => ({ data: null, error: new Error('denied') });
  const stop = api.start(); await flush(); await tick(t, 0);
  assert.equal(api.states.at(-1).status, 'error');
  assert.equal(signs(api), 1);
  for (const [wait, count] of [[30_000, 2], [120_000, 3], [600_000, 4]]) {
    await tick(t, wait - 1); assert.equal(signs(api), count - 1);
    await tick(t, 1); assert.equal(signs(api), count);
  }
  await tick(t, 24 * 3600_000); assert.equal(signs(api), 4);
  stop();
});

test('a retry waits while the tab is hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let shown;
  globalThis.document = { visibilityState: 'hidden', addEventListener: (_name, fn) => { shown = fn; }, removeEventListener: () => { shown = undefined; } };
  t.after(() => { delete globalThis.document; });
  const api = fake(); api.sign = async () => ({ data: null, error: new Error('offline') });
  const stop = api.start(); await flush(); await tick(t, 0); await tick(t, 30_000);
  assert.equal(signs(api), 1);
  globalThis.document.visibilityState = 'visible'; shown(); await flush();
  assert.equal(signs(api), 2);
  stop();
});

test('same-user auth events neither blank nor re-sign; reopening reuses the address until 5 minutes before expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const api = fake(); let stop = api.start(); await flush(); await tick(t, 0);
  const before = api.states.length;
  api.event('a'); await flush(); await tick(t, 0);
  assert.equal(api.states.length, before);
  assert.equal(signs(api), 1);
  stop(); stop = api.start(); await flush(); await tick(t, 0);
  assert.equal(signs(api), 1);
  assert.equal(api.states.at(-1).urls[row.source_url], 'https://storage.example/file?token=short');
  await tick(t, 55 * 60_000); assert.equal(signs(api), 2);
  // 로그아웃하면(상세가 닫혀 있어도) 저장해 둔 주소를 버린다.
  stop(); api.event(null); api.event('a'); stop = api.start(); await flush(); await tick(t, 0);
  assert.equal(signs(api), 3);
  stop(); api.event('b'); stop = api.start(); await flush(); await tick(t, 0);
  assert.equal(signs(api), 4);
  stop();
});

test('new club names (p-) are signed from the club bucket only', async () => {
  const api = fake();
  const name = `p-${'c'.repeat(32)}.jpg`;
  api.query = async () => ({ data: [{ ...row, storage_path: name, bucket: 'club-media', kind: 'image' }, { ...row, source_url: 'x', storage_path: name }], error: null });
  const stop = api.start(); await settled(); stop();
  assert.deepEqual(api.calls.filter(Array.isArray), [['club-media', name, 3600, undefined]]);
});

test('malformed storage paths are never sent to signing; unmount ignores pending results', async () => {
  const api = fake(); api.query = async () => ({ data: [{ ...row, storage_path: '../bad' }], error: null });
  const stop = api.start(); await settled();
  assert.equal(api.calls.some(Array.isArray), false);
  stop(); assert.ok(api.calls.includes('unsubscribe'));
  const late = fake(); const wait = deferred(); late.sign = () => wait.promise;
  const close = late.start(); await settled(); close(); const before = late.states.length;
  wait.resolve({ data: { signedUrl: 'https://storage.example/late' }, error: null }); await settled();
  assert.equal(late.states.length, before);
});

test('one thrown signing failure keeps the original link and still signs the next image', async () => {
  const api = fake();
  const image = { ...row, source_url: 'https://semi.skku.edu/poster', kind: 'image', storage_path: 'b'.repeat(32) + '.png' };
  api.query = async () => ({ data: [row, image], error: null });
  let first = true;
  api.sign = async () => {
    if (first) { first = false; throw new Error('offline'); }
    return { data: { signedUrl: 'https://storage.example/poster' }, error: null };
  };
  const stop = api.start();
  try {
    await settled();
    const state = api.states.at(-1);
    assert.equal(state.urls[row.source_url], undefined);
    assert.equal(state.urls[image.source_url], 'https://storage.example/poster');
    assert.deepEqual(api.calls.filter(Array.isArray).at(-1), ['login-board-media', image.storage_path, 3600, undefined]);
  } finally { stop(); }
});
