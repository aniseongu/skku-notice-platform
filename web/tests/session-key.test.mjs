import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { sessionKey, storedSessionUserId, clearStoredSession } from '../src/service-restriction.ts';

const GATEWAY = 'https://skku-notice-db.asw3521.workers.dev';
const PROD = 'https://puspyfotjyxyhchbiudi.supabase.co';

test('existing addresses keep the exact supabase-js default key', () => {
  for (const url of [PROD, 'https://mock-admin.supabase.co', 'http://127.0.0.1:54321', 'http://localhost:54321']) {
    assert.equal(sessionKey(url), createClient(url, 'sb_publishable_test').storageKey, url);
  }
});

test('the gateway address shares the production key, so switching URLs keeps the login', () => {
  assert.equal(sessionKey(GATEWAY), 'sb-puspyfotjyxyhchbiudi-auth-token');
  assert.equal(sessionKey(`${GATEWAY}/`), sessionKey(PROD));
  assert.equal(sessionKey('https://other.asw3521.workers.dev'), 'sb-other-auth-token');
});

test('stored session is read and cleared under the same key from either address', () => {
  const store = new Map([[sessionKey(PROD), JSON.stringify({ user: { id: 'u1' } })]]);
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, removeItem: (k) => { store.delete(k); } };
  try {
    assert.equal(storedSessionUserId(GATEWAY), 'u1');
    clearStoredSession(GATEWAY);
    assert.equal(storedSessionUserId(PROD), null);
  } finally { delete globalThis.localStorage; }
});
