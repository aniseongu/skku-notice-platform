import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { createRestriction, serviceReopened, serviceStopped, isRestrictedError, PROBE_WINDOW_MS, RESTRICT_FIRST_MS, RESTRICT_MAX_MS, reopenText } from '../src/service-restriction.ts';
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
  await f('https://x/rest/v1/a'); now.advance(r.remainingMs() + 1); await f('https://x/rest/v1/a');
  assert.equal(r.remainingMs(), 30 * MIN);
  now.advance(r.remainingMs() + 1); mode = 'good'; await f('https://x/rest/v1/a');
  assert.equal(r.active(), false);
  mode = 'bad'; await f('https://x/rest/v1/a');
  assert.equal(r.remainingMs(), RESTRICT_FIRST_MS);
});

test('a manual probe lets one short window through and re-latches when it 402s again', async () => {
  const now = clock(); const r = createRestriction(now);
  let calls = 0;
  const f = r.wrap(async () => { calls += 1; return restricted(); });
  await f('https://x/rest/v1/a');
  r.probe();
  assert.equal(r.active(), false);
  await f('https://x/rest/v1/b');
  assert.equal(calls, 2);
  assert.equal(r.active(), true);                       // re-latched, same length
  assert.equal(r.remainingMs(), RESTRICT_FIRST_MS);
  now.advance(PROBE_WINDOW_MS + 1);
  await f('https://x/rest/v1/c');
  assert.equal(calls, 2);
});

test('a probe that succeeds clears the latch', async () => {
  const now = clock(); const r = createRestriction(now);
  let good = false;
  const f = r.wrap(async () => (good ? ok() : restricted()));
  await f('https://x/rest/v1/a');
  good = true; r.probe();
  await f('https://x/rest/v1/a');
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

test('1: non-402 failures (500, 401, storage) never reset the backoff; only an ok /rest/v1/ response does', async () => {
  const now = clock(); const r = createRestriction(now);
  let mode = 'bad';
  const f = r.wrap(async (url) => (mode === 'bad' ? restricted() : mode === 'err' ? new Response('x', { status: 500 }) : ok()));
  await f('https://x.supabase.co/rest/v1/a'); now.advance(r.remainingMs() + 1);
  await f('https://x.supabase.co/rest/v1/a');
  assert.equal(r.remainingMs(), 30 * MIN);
  mode = 'err'; now.advance(r.remainingMs() + 1);
  await f('https://x.supabase.co/rest/v1/a');                       // 500 after the latch lapsed
  await f('https://x.supabase.co/storage/v1/object/a');
  await f('https://x.supabase.co/functions/v1/byok');               // still failing (500 probe): not a clear
  mode = 'bad'; await f('https://x.supabase.co/rest/v1/a');
  assert.equal(r.remainingMs(), 60 * MIN, 'level kept growing');
  now.advance(r.remainingMs() + 1); mode = 'ok';
  await f('https://x.supabase.co/rest/v1/a');                       // real success clears
  mode = 'bad'; await f('https://x.supabase.co/rest/v1/a');
  assert.equal(r.remainingMs(), RESTRICT_FIRST_MS);
});

test('2: a 402 on a manual probe re-arms the current duration, repeated taps do not escalate', async () => {
  const now = clock(); const r = createRestriction(now);
  const f = r.wrap(async () => restricted());
  await f('https://x/rest/v1/a');
  for (let i = 0; i < 6; i += 1) { r.probe(); await f('https://x/rest/v1/a'); now.advance(PROBE_WINDOW_MS + 1); }
  assert.ok(r.remainingMs() <= RESTRICT_FIRST_MS);
  assert.ok(r.remainingMs() > RESTRICT_FIRST_MS - 60_000);
});

test('3: retryable auth errors are recognized so a local sign-out during restriction still completes', async () => {
  const { isRetryableAuthError } = await import('../src/service-restriction.ts');
  assert.equal(isRetryableAuthError(new TypeError('Failed to fetch')), true);
  assert.equal(isRetryableAuthError({ name: 'AuthRetryableFetchError' }), true);
  assert.equal(isRetryableAuthError({ name: 'AuthApiError' }), false);
  const r = createRestriction(clock());
  const client = createClient('https://x.supabase.co', 'sb_publishable_test', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: r.wrap(async () => restricted()) } });
  await r.wrap(async () => restricted())('https://x.supabase.co/rest/v1/a');
  const { error } = await client.auth.signOut({ scope: 'local' });
  assert.ok(!error || isRetryableAuthError(error));
});

test('4: the resume hook runs once, after the latch lapses and before the first non-auth request', async () => {
  const now = clock(); const r = createRestriction(now);
  let hooks = 0, mode = 'bad';
  r.onResume(async () => { hooks += 1; });
  const f = r.wrap(async () => (mode === 'bad' ? restricted() : ok()));
  await f('https://x/rest/v1/a');
  await f('https://x/rest/v1/a');
  assert.equal(hooks, 0, 'not while latched');
  now.advance(r.remainingMs() + 1); mode = 'ok';
  await Promise.all([f('https://x/rest/v1/a'), f('https://x/rest/v1/b')]);
  assert.equal(hooks, 1);
  await f('https://x/rest/v1/c');
  assert.equal(hooks, 1, 'cleared: no more hook');
});

test('5: after the latch lapses exactly one REST read goes out as the probe; the rest stay local until its outcome', async () => {
  const now = clock(); const r = createRestriction(now);
  let calls = 0, mode = 'bad', release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = r.wrap(async () => { calls += 1; if (mode === 'slow') { await gate; return ok(); } return restricted(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); mode = 'slow'; calls = 0;
  const results = await Promise.all([
    (async () => { const p = f('https://x/rest/v1/a'); await Promise.resolve(); return p; })(),
    f('https://x/rest/v1/b'), f('https://x/rest/v1/rpc/set_notice_read', { method: 'POST', body: '{}' }), f('https://x/rest/v1/c', { method: 'PATCH', body: '{}' }),
    (async () => { await new Promise((resolve) => setTimeout(resolve, 5)); now.advance(PROBE_WINDOW_MS * 3); release(); return null; })(),
  ]);
  assert.equal(calls, 1, 'one probe only');
  assert.deepEqual(results.slice(0, 4).map((x) => x.status), [200, 402, 402, 402]);
  assert.equal(r.active(), false, 'a slow (4s+) successful probe still clears the latch');
  assert.equal(r.remainingMs(), 0);
});

test('5b: a 402 on the designated probe re-arms; a probe that fails with a network error frees the slot', async () => {
  const now = clock(); const r = createRestriction(now);
  let mode = 'bad', calls = 0;
  const f = r.wrap(async () => { calls += 1; if (mode === 'net') throw new TypeError('Failed to fetch'); return mode === 'bad' ? restricted() : ok(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); mode = 'net';
  await assert.rejects(f('https://x/rest/v1/a'), TypeError);
  assert.equal(r.active(), false);                                  // still lapsed, still latched
  mode = 'bad'; await f('https://x/rest/v1/a');
  assert.equal(r.remainingMs(), 30 * MIN);
  assert.equal(calls, 3);
});

test('6: a 402 on the resume auth request re-latches and the queued REST read is not sent', async () => {
  const now = clock(); const r = createRestriction(now);
  const sent = [];
  const f = r.wrap(async (url) => { sent.push(String(url)); return restricted(); });
  r.onResume(async () => { await f('https://x/auth/v1/token?grant_type=refresh_token', { method: 'POST' }); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); sent.length = 0;
  const res = await f('https://x/rest/v1/b');
  assert.equal(res.status, 402);
  assert.deepEqual(sent, ['https://x/auth/v1/token?grant_type=refresh_token']);
  assert.equal(r.active(), true);
  assert.ok(r.remainingMs() > RESTRICT_FIRST_MS, 'a real 402 during the refresh keeps the longer pause, not the 30-second retry');
});

test('7: logout/account switch while waiting on the resume hook drops the already-built request (never sent)', async () => {
  const now = clock(); const r = createRestriction(now);
  let sent = 0, release;
  const f = r.wrap(async () => { sent += 1; return restricted(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); sent = 0;
  r.onResume(() => new Promise((resolve) => { release = resolve; }));
  const pending = f('https://x/rest/v1/a', { headers: { authorization: 'Bearer account-A' } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  r.invalidate(); release();
  assert.equal((await pending).status, 402);
  assert.equal(sent, 0);
});

test('8: a resume hook that cannot restore the session keeps requests from going out as anonymous', async () => {
  const now = clock(); const r = createRestriction(now);
  let sent = 0;
  const f = r.wrap(async () => { sent += 1; return restricted(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); sent = 0;
  r.onResume(async () => { throw new Error('session refresh pending'); });
  assert.equal((await f('https://x/rest/v1/a')).status, 402);
  assert.equal(sent, 0);
});

test('9: a backfill count that fails (local 402) keeps the last value and is re-read later', async () => {
  const { startBackfillPoll, accountQueries } = await import('../src/account-queries.ts');
  const seen = []; let mode = 'ok', loads = 0;
  const poll = startBackfillPoll({ userId: 'u-poll', load: async () => { loads += 1; if (mode === 'bad') throw Object.assign(new Error('x'), { status: 402 }); return 7; }, onCount: (n) => seen.push(n), onDecrease: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(seen, [7]);
  mode = 'bad'; poll.refetch(); await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(seen, [7], 'failure did not record 0');
  mode = 'ok'; poll.refetch(); await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(seen, [7, 7]);
  poll.stop(); accountQueries.clear();

  // a first read that fails is also retried by refetch (the old count>0 guard skipped it forever)
  const seen2 = []; mode = 'bad';
  const poll2 = startBackfillPoll({ userId: 'u-poll2', load: async () => { if (mode === 'bad') throw Object.assign(new Error('x'), { status: 402 }); return 3; }, onCount: (n) => seen2.push(n), onDecrease: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(seen2, []);
  mode = 'ok'; poll2.refetch(); await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(seen2, [3]);
  poll2.stop(); accountQueries.clear();
});

// ---- 2차 리뷰 반영 ----
test('N: with no 402 ever, requests pass through untouched: same count, same arguments, no hook, no probe, no signal added', async () => {
  const r = createRestriction(clock());
  const seen = [];
  let hooks = 0;
  r.onResume(async () => { hooks += 1; });
  const f = r.wrap(async (input, init) => { seen.push([input, init]); return ok(); });
  const init1 = { method: 'POST', body: '{}' }, init2 = { headers: { apikey: 'k' } };
  await f('https://x/rest/v1/a'); await f('https://x/rest/v1/rpc/b', init1); await f('https://x/auth/v1/user', init2); await f('https://x/functions/v1/byok', init1);
  assert.equal(seen.length, 4);
  assert.equal(seen[1][1], init1); assert.equal(seen[2][1], init2);   // 같은 객체 그대로
  assert.equal(hooks, 0);
  assert.equal(r.blocked(), false); assert.equal(r.observed(), false);
});

test('N2: observed() turns true only after a real 402', async () => {
  const r = createRestriction(clock());
  assert.equal(r.observed(), false);
  await r.wrap(async () => restricted())('https://x/rest/v1/a');
  assert.equal(r.observed(), true);
});

test('H1: a failed resume hook result is discarded; the next probe retries the hook', async () => {
  const now = clock(); const r = createRestriction(now);
  let hooks = 0, sent = 0, hookOk = false, mode = 'bad';
  r.onResume(async () => { hooks += 1; if (!hookOk) throw new Error('refresh blocked'); });
  const f = r.wrap(async () => { sent += 1; return mode === 'bad' ? restricted() : ok(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); sent = 0;
  assert.equal((await f('https://x/rest/v1/a')).status, 402);
  assert.equal(sent, 0); assert.equal(hooks, 1);
  hookOk = true; mode = 'ok';
  now.advance(31_000);
  assert.equal((await f('https://x/rest/v1/a')).status, 200);   // hook retried, session back, not stuck for another cycle
  assert.equal(hooks, 2);
  assert.equal(r.blocked(), false);
});

test('P1: after expiry only writes arrive: one tiny GET probe goes first (with the request headers), then the write is sent', async () => {
  const now = clock(); const r = createRestriction(now);
  const calls = []; let mode = 'bad';
  const f = r.wrap(async (input, init) => { calls.push([String(input), init?.method ?? 'GET', new Headers(init?.headers).get('authorization')]); return mode === 'bad' ? restricted() : ok(); });
  await f('https://x.supabase.co/rest/v1/a');
  now.advance(r.remainingMs() + 1); calls.length = 0; mode = 'ok';
  const write = (n) => f('https://x.supabase.co/rest/v1/rpc/set_notice_read_v2', { method: 'POST', body: '{}', headers: { authorization: 'Bearer A', apikey: 'k', 'content-type': 'application/json' } });
  const results = await Promise.all([write(1), write(2)]);
  assert.deepEqual(results.map((x) => x.status).sort(), [200, 402]);
  assert.equal(calls.length, 2);
  assert.match(calls[0][0], /\/rest\/v1\/user_notice_states\?select=notice_id&limit=1$/); assert.equal(calls[0][1], 'GET'); assert.equal(calls[0][2], 'Bearer A');
  assert.equal(calls[1][1], 'POST');
  assert.equal(r.blocked(), false);
  await write(3);   // queue resumes
  assert.equal(calls.length, 3);
});

test('P2: a 402 on the write-only probe re-arms and the write is never sent', async () => {
  const now = clock(); const r = createRestriction(now);
  const calls = [];
  const f = r.wrap(async (input, init) => { calls.push(init?.method ?? 'GET'); return restricted(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1); calls.length = 0;
  assert.equal((await f('https://x/rest/v1/rpc/w', { method: 'POST', body: '{}' })).status, 402);
  assert.deepEqual(calls, ['GET']);
  assert.equal(r.remainingMs(), 30 * MIN);
});

test('A1: a probe that outlives the cap is aborted; an account switch aborts it and its late 402 cannot re-latch', async () => {
  const now = clock(); const r = createRestriction(now, 30);
  let signal, release;
  const f = r.wrap(async (input, init) => {
    if (init?.signal) { signal = init.signal; await new Promise((resolve, reject) => { release = resolve; init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); }); return restricted(); }
    return restricted();
  });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1);
  const slow = f('https://x/rest/v1/b').catch((e) => e.name);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(signal.aborted, true, 'aborted after the cap');
  assert.equal(await slow, 'AbortError');
  // account switch
  let sig2, release2;
  const g = r.wrap(async (input, init) => { sig2 = init.signal; return new Promise((resolve) => { release2 = () => resolve(restricted()); }); });
  const before = r.remainingMs();
  const p = g('https://x/rest/v1/c');
  await new Promise((resolve) => setTimeout(resolve, 5));
  r.invalidate();
  assert.equal(sig2.aborted, true);
  release2(); await p;
  assert.equal(r.remainingMs(), before, 'stale probe did not re-latch');
});

test('A2: a late probe 200 cannot clear a latch that a newer 402 set', async () => {
  const now = clock(); const r = createRestriction(now);
  let releaseSlow;
  let n = 0;
  const f = r.wrap(async (input) => { n += 1; if (String(input).includes('slow')) return new Promise((resolve) => { releaseSlow = () => resolve(ok()); }); return restricted(); });
  await f('https://x/rest/v1/a');
  now.advance(r.remainingMs() + 1);
  const slow = f('https://x/rest/v1/slow');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await f('https://x/auth/v1/token', { method: 'POST' }).catch(() => undefined);   // newer 402 re-latches while the probe is out
  releaseSlow(); await slow;
  assert.equal(r.blocked(), true);
});

test('S1: stored session record is keyed by the configured project and cleared on demand', async () => {
  const { storedSessionUserId, clearStoredSession } = await import('../src/service-restriction.ts');
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  mem.set('sb-abc-auth-token', JSON.stringify({ user: { id: 'u-abc' } }));
  mem.set('sb-other-auth-token', JSON.stringify({ user: { id: 'u-other' } }));
  assert.equal(storedSessionUserId('https://abc.supabase.co'), 'u-abc');
  assert.equal(storedSessionUserId('https://zzz.supabase.co'), null);
  clearStoredSession('https://abc.supabase.co');
  assert.equal(storedSessionUserId('https://abc.supabase.co'), null);
  assert.equal(mem.has('sb-other-auth-token'), true);
});

test('B1: backfill poll — a restricted failure is retried by refetch; an ordinary count of 0 is never re-read (original guard)', async () => {
  const { startBackfillPoll, accountQueries } = await import('../src/account-queries.ts');
  let loads = 0;
  const poll = startBackfillPoll({ userId: 'u-b1', load: async () => { loads += 1; return 0; }, onCount: () => {}, onDecrease: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  poll.refetch(); poll.refetch(); await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(loads, 1, 'zero count: no extra request');
  poll.stop(); accountQueries.clear();
});

test('login: a stopped service (402) is reported before leaving the site; anything else lets the login go on', async () => {
  const seen = [];
  const answer = (status) => async (url, init) => { seen.push([url, init.headers.apikey]); return new Response('{}', { status }); };
  assert.equal(await serviceStopped('https://x/', 'k', answer(402)), true);
  assert.equal(await serviceStopped('https://x', 'k', answer(200)), false);
  assert.equal(await serviceStopped('https://x', 'k', answer(503)), false);
  assert.equal(await serviceStopped('https://x', 'k', async () => { throw new TypeError('offline'); }), false);
  // 다시 열린 것은 정상 응답으로만 안다(오류·끊김을 복구로 보지 않는다).
  for (const [status, open] of [[200, true], [402, false], [503, false]]) assert.equal(await serviceReopened('https://x', 'k', async () => new Response('', { status })), open);
  assert.equal(await serviceReopened('https://x', 'k', async () => { throw new TypeError('offline'); }), false);
  assert.equal(await serviceStopped(undefined, 'k', answer(402)), false);
  const slow = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('timeout'))));
  const keep = setTimeout(() => {}, 1000);
  assert.equal(await serviceStopped('https://x', 'k', slow, 20), false);
  clearTimeout(keep);
  assert.deepEqual(seen[0], ['https://x/auth/v1/health', 'k']);
});

test('다시 열릴 날짜는 그날까지만 말한다', () => {
  assert.match(reopenText('2027-01-02'), /1월 6일쯤/);
  assert.match(reopenText('2027-01-06'), /1월 6일쯤/);
  assert.doesNotMatch(reopenText('2027-01-07'), /1월 6일/);
});
