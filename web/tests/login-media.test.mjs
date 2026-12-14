import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { watchLoginMedia } from '../src/login-media.ts';

const path = `${'a'.repeat(32)}.pdf`;
const row = { source_url: 'https://sce.skku.edu/a', storage_path: path, kind: 'file', file_name: 'a.pdf' };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
function fake() {
  let event;
  let session = { user: { id: 'a' } };
  const calls = [];
  const states = [];
  const api = {
    query: async () => ({ data: [row], error: null }),
    sign: async () => ({ data: { signedUrl: 'https://storage.example/file?token=short' }, error: null }),
    auth: {
      onAuthStateChange(fn) { event = fn; return { data: { subscription: { unsubscribe() { calls.push('unsubscribe'); } } } }; },
      getSession: async () => ({ data: { session } }),
    },
    from(table) { calls.push(table); return { select: () => ({ eq: (_field, id) => { calls.push(id); return api.query(); } }) }; },
    storage: { from(bucket) { return { createSignedUrl: (...args) => { calls.push([bucket, ...args]); return api.sign(); } }; } },
    event(id) { session = id ? { user: { id } } : null; event(id ? 'SIGNED_IN' : 'SIGNED_OUT', session); },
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

test('missing migration and signing failures retain original-link fallback; later auth retries recover', async () => {
  const api = fake(); api.query = async () => ({ error: new Error('missing table'), data: null });
  const stop = api.start();
  try {
    await settled(); assert.equal(api.states.at(-1).status, 'error');
    assert.deepEqual(Object.keys(api.states.at(-1).urls), []);
    api.query = async () => ({ data: [row], error: null });
    api.sign = async () => ({ data: null, error: new Error('denied') });
    api.event('a'); await settled(); assert.equal(api.states.at(-1).status, 'error');
    api.sign = async () => ({ data: { signedUrl: 'https://storage.example/retry' }, error: null });
    api.event('a'); await settled(); assert.equal(api.states.at(-1).status, 'ready');
    assert.equal(api.states.at(-1).urls[row.source_url], 'https://storage.example/retry');
  } finally { stop(); }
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
