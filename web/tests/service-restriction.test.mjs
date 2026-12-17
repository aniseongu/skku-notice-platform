import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { createRestriction, isRestrictedError, PROBE_WINDOW_MS, RESTRICT_FIRST_MS, RESTRICT_MAX_MS } from '../src/service-restriction.ts';
import { loadReadQueue, pushRead, settleReadUpload, storeReadQueue } from '../src/notice-state-sync.ts';
import { setLocalOwner } from '../src/local-scope.ts';

const MIN = 60_000;
function clock(start = 1_000_000) { let t = start; const now = () => t; now.advance = (ms) => { t += ms; }; return now; }
const restricted = () => new Response('{"message":"restricted"}', { status: 402, headers: { 'content-type': 'application/json' } });
const ok = () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });

test('first 402 latches for 15 minutes and later hits back off up to 60 minutes', async () => {
  const now = clock(); const r = createRestriction(now);
  const f = r.wrap(async () => restricted());
  assert.equal(r.active(), false);
  await f('https://x.supabase.co/rest/v1/a');
  assert.equal(r.active(), true);
  assert.equal(r.remainingMs(), RESTRICT_FIRST_MS);
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    now.advance(r.remainingMs() + 1);          // latch expired -> one real request goes out and 402s again
    assert.equal(r.active(), false);
    await f('https://x.supabase.co/rest/v1/a');
    seen.push(r.remainingMs());
  }
  assert.deepEqual(seen, [30 * MIN, 60 * MIN, 60 * MIN, 60 * MIN, 60 * MIN]);
  assert.ok(Math.max(...seen) <= RESTRICT_MAX_MS);
});

test('while latched no request reaches the network (reads and writes), they get a local 402', async () => {
  const now = clock(); const r = createRestriction(now);
  let calls = 0;
  const f = r.wrap(async () => { calls += 1; return restricted(); });
  await f('https://x.supabase.co/rest/v1/a');
  assert.equal(calls, 1);
  for (let i = 0; i < 50; i += 1) {
    assert.equal((await f('https://x.supabase.co/rest/v1/a')).status, 402);
    assert.equal((await f('https://x.supabase.co/rest/v1/rpc/set_notice_read', { method: 'POST', body: '{}' })).status, 402);
  }
  assert.equal(calls, 1);
  now.advance(RESTRICT_FIRST_MS + 1);
  const ok1 = r.wrap(async () => { calls += 1; return ok(); });
  assert.equal((await ok1('https://x.supabase.co/rest/v1/a')).status, 200);
  assert.equal(calls, 2);
});

test('success after the latch lapses resets the backoff to 15 minutes', async () => {
  const now = clock(); const r = createRestriction(now);
  let mode = 'bad';
  const f = r.wrap(async () => (mode === 'bad' ? restricted() : ok()));
  await f('https://x/a'); now.advance(r.remainingMs() + 1); await f('https://x/a');
  assert.equal(r.remainingMs(), 30 * MIN);
  now.advance(r.remainingMs() + 1); mode = 'good'; await f('https://x/a');
  assert.equal(r.active(), false);
  mode = 'bad'; await f('https://x/a');
  assert.equal(r.remainingMs(), RESTRICT_FIRST_MS);
});

test('a manual probe lets one short window through and re-latches when it 402s again', async () => {
  const now = clock(); const r = createRestriction(now);
  let calls = 0;
  const f = r.wrap(async () => { calls += 1; return restricted(); });
  await f('https://x/a');
  r.probe();
  assert.equal(r.active(), false);
  await f('https://x/b');
  assert.equal(calls, 2);
  assert.equal(r.active(), true);                       // re-latched, longer
  assert.equal(r.remainingMs(), 30 * MIN);
  now.advance(PROBE_WINDOW_MS + 1);
  await f('https://x/c');
  assert.equal(calls, 2);
});

test('a probe that succeeds clears the latch', async () => {
  const now = clock(); const r = createRestriction(now);
  let good = false;
  const f = r.wrap(async () => (good ? ok() : restricted()));
  await f('https://x/a');
  good = true; r.probe();
  await f('https://x/a');
  now.advance(PROBE_WINDOW_MS + 1);
  assert.equal(r.active(), false);
});

test('auth requests never come back as 402: they fail like a network error so the session survives', async () => {
  const r = createRestriction(clock());
  const f = r.wrap(async () => restricted());
  await assert.rejects(f('https://x.supabase.co/auth/v1/token?grant_type=refresh_token', { method: 'POST' }), TypeError);
  assert.equal(r.active(), true);                       // the 402 still latched everything else
  await assert.rejects(f('https://x.supabase.co/auth/v1/token', { method: 'POST' }), TypeError);
});

test('402 on token refresh keeps an expired session in storage (supabase-js sees a retryable error)', async () => {
  const r = createRestriction(clock());
  let calls = 0;
  const store = new Map();
  const key = 'sb-test-auth-token';
  const session = { access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) - 100, user: { id: 'u1', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2020-01-01' } };
  store.set(key, JSON.stringify(session));
  const client = createClient('https://x.supabase.co', 'sb_publishable_test', {
    auth: { storageKey: key, autoRefreshToken: false, persistSession: true, detectSessionInUrl: false, storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } },
    global: { fetch: r.wrap(async () => { calls += 1; return restricted(); }) },
  });
  await client.auth.refreshSession().catch(() => undefined);   // supabase-js retries retryable errors internally; those retries must stay local
  assert.ok(store.has(key), 'session must not be removed');
  assert.equal(calls, 1, 'only the first attempt reached the network; the retries were blocked by the latch');
});

test('pending read writes stay in the durable queue while restricted and are not settled', async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  setLocalOwner('u1');
  storeReadQueue('u1', new Map([['a/1', { read: true, rev: 7 }]]));
  const r = createRestriction(clock());
  let calls = 0;
  const client = createClient('https://x.supabase.co', 'sb_publishable_test', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: r.wrap(async () => { calls += 1; return restricted(); }) } });
  const guard = async () => true;
  assert.equal(await pushRead(client, [{ id: 'a/1', read: true }], guard).catch(() => false), false);
  assert.equal(calls, 1, 'one real attempt only (no legacy-RPC fallback)');
  assert.equal(await pushRead(client, [{ id: 'a/1', read: true }], guard).catch(() => false), false);
  assert.equal(calls, 1, 'latched: nothing sent');
  assert.deepEqual([...loadReadQueue('u1')], [['a/1', { read: true, rev: 7 }]]);
  void settleReadUpload;
});

test('isRestrictedError recognizes supabase-js style errors', () => {
  assert.equal(isRestrictedError({ status: 402 }), true);
  assert.equal(isRestrictedError({ code: '402' }), true);
  assert.equal(isRestrictedError({ context: { status: 402 } }), true);
  assert.equal(isRestrictedError({ status: 500 }), false);
  assert.equal(isRestrictedError(null), false);
});
