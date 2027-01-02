import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { retryUnauthorized } from '../src/retry-unauthorized.ts';

const jwt = (sub, n) => `h.${Buffer.from(JSON.stringify({ sub, n })).toString('base64url')}.s`;
const OLD = jwt('a', 1), NEW = jwt('a', 2), OTHER = jwt('b', 1);
const REST = 'https://x.supabase.co/rest/v1/t';
const auth = (token) => ({ headers: { authorization: `Bearer ${token}` } });

function setup({ accept = [NEW], current = OLD, next = NEW } = {}) {
  const state = { current, refreshed: 0, sent: [] };
  const fetch = retryUnauthorized(async (_input, init) => {
    const token = new Headers(init?.headers).get('authorization')?.slice(7) ?? '';
    state.sent.push(token);
    return new Response(null, { status: accept.includes(token) ? 200 : 401 });
  }, {
    current: async () => state.current,
    refresh: async () => { state.refreshed += 1; await null; if (next) state.current = next; return next; },
  });
  return { state, fetch };
}

test('a 401 refreshes once and repeats the request, even when many fail together', async () => {
  const { state, fetch } = setup();
  const results = await Promise.all([fetch(REST, auth(OLD)), fetch(REST, auth(OLD)), fetch(REST, { method: 'POST', body: '{}', ...auth(OLD) })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.equal(state.refreshed, 1);
  assert.equal(state.sent.length, 6);
});

test('a late 401 for the old token reuses the already refreshed one', async () => {
  const { state, fetch } = setup({ current: NEW });
  assert.equal((await fetch(REST, auth(OLD))).status, 200);
  assert.equal(state.refreshed, 0);
});

test('a server that rejects the new token too does not cause a refresh loop', async () => {
  const { state, fetch } = setup({ accept: [] });
  assert.equal((await fetch(REST, auth(OLD))).status, 401);
  assert.equal(state.sent.length, 2);
  for (let i = 0; i < 5; i += 1) await fetch(REST, auth(NEW));
  assert.equal(state.refreshed, 1);
  assert.equal(state.sent.length, 7);
});

test('no retry after sign-out, account switch or a failed refresh', async () => {
  for (const options of [{ current: null }, { current: OTHER }, { next: OTHER }, { next: null }]) {
    const { state, fetch } = setup({ accept: [NEW, OTHER], ...options });
    assert.equal((await fetch(REST, auth(OLD))).status, 401);
    assert.deepEqual(state.sent, [OLD]);
  }
});

test('an account switch while the refresh is pending stops the repeat', async () => {
  const sent = [];
  let reads = 0;
  const fetch = retryUnauthorized(async (_input, init) => { sent.push(new Headers(init.headers).get('authorization').slice(7)); return new Response(null, { status: 401 }); }, {
    current: async () => (reads++ === 0 ? OLD : OTHER), refresh: async () => NEW,
  });
  assert.equal((await fetch(REST, auth(OLD))).status, 401);
  assert.deepEqual(sent, [OLD]);
});

test('auth requests, anonymous requests and other statuses are left alone', async () => {
  const { state, fetch } = setup();
  await fetch('https://x.supabase.co/auth/v1/user', auth(OLD));
  await fetch(REST, auth('sb_publishable_key'));
  await fetch(REST);
  assert.equal(state.refreshed, 0);
  assert.equal(state.sent.length, 3);
});

test('with a real supabase-js client an unexpired rejected token is refreshed and the query succeeds', async () => {
  const url = 'https://skku-notice-db.asw3521.workers.dev';
  const now = Math.floor(Date.now() / 1000);
  const store = new Map([['k', JSON.stringify({ access_token: OLD, refresh_token: 'r1', expires_at: now + 3000, expires_in: 3000, token_type: 'bearer', user: { id: 'a' } })]]);
  const calls = [];
  const send = retryUnauthorized(async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/auth/v1/token') return json({ access_token: NEW, refresh_token: 'r2', expires_in: 3600, expires_at: now + 3600, token_type: 'bearer', user: { id: 'a' } });
    return new Headers(init.headers).get('authorization') === `Bearer ${NEW}` ? json([{ ok: 1 }]) : json({ code: 'PGRST301' }, 401);
  }, {
    current: async () => (await client.auth.getSession()).data.session?.access_token ?? null,
    refresh: async () => (await client.auth.refreshSession()).data.session?.access_token ?? null,
  });
  const client = createClient(url, 'sb_publishable_test', {
    auth: { storageKey: 'k', autoRefreshToken: false, detectSessionInUrl: false, storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); } } },
    global: { fetch: send },
  });
  const { data, error } = await client.from('t').select('*');
  assert.equal(error, null);
  assert.deepEqual(data, [{ ok: 1 }]);
  assert.deepEqual(calls, ['/rest/v1/t', '/auth/v1/token', '/rest/v1/t']);
});
