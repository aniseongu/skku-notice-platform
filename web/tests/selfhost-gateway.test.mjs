import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../infra/cloudflare/selfhost-gateway/worker.js';

const KEY = 'sb_publishable_test', JWT = 'aa.bb.cc', BASE = 'https://gate.example';
function setup(over = {}) {
  const sent = [];
  const pass = { limit: async () => ({ success: true }) };
  const env = { OPEN: '1', AUTH_LIMIT: pass, DATA_LIMIT: pass, ORIGIN: { fetch: async (url, init) => { sent.push({ url, init }); return new Response('{}'); } }, ...over };
  const call = (path, { method = 'GET', headers = { apikey: KEY }, body } = {}) => worker.fetch(new Request(BASE + path, { method, headers, body }), env);
  return { sent, call };
}

test('passes public keys and login tokens, with the real client address only', async () => {
  const { sent, call } = setup();
  const headers = { apikey: KEY, authorization: `Bearer ${JWT}`, 'x-forwarded-for': '1.1.1.1', 'cf-connecting-ip': '2.2.2.2', cookie: 'a=b' };
  assert.equal((await call('/rest/v1/notices?select=id', { headers })).status, 200);
  assert.equal(sent[0].url, 'http://127.0.0.1:8000/rest/v1/notices?select=id');
  assert.equal(sent[0].init.headers.get('x-forwarded-for'), '2.2.2.2');
  assert.equal(sent[0].init.headers.get('cookie'), null);
});

test('refuses server keys in any form, and requests without a key', async () => {
  const { sent, call } = setup();
  for (const headers of [{}, { apikey: 'sb_secret_x' }, { apikey: `${KEY}, sb_secret_x` }, { apikey: 'SB_SECRET_x' }, { apikey: KEY, authorization: 'Bearer sb_secret_x' }, { apikey: KEY, authorization: 'Basic x' }]) {
    assert.equal((await call('/rest/v1/notices', { headers })).status, 401, JSON.stringify(headers));
  }
  assert.equal((await call('/auth/v1/callback?code=1', { headers: { apikey: 'sb_secret_x' } })).status, 401);
  assert.equal(sent.length, 0);
});

test('refuses other paths, methods, unknown or large bodies, and everything when closed', async () => {
  const { sent, call } = setup();
  for (const path of ['/', '/auth/v1/admin/users', '/auth/v1/signup', '/rest/v1/', '/rest/v1/a%2Fb', '/rest/v1//a', '/rest/v1/a/../../auth/v1/admin']) assert.equal((await call(path)).status, 404, path);
  const post = (length) => call('/rest/v1/t', { method: 'POST', body: '{}', headers: { apikey: KEY, ...(length ? { 'content-length': length } : {}) } });
  assert.equal((await post()).status, 411);
  assert.equal((await post('2000001')).status, 413);
  assert.equal((await call('/rest/v1/t', { method: 'PROPFIND' })).status, 405);
  assert.equal(sent.length, 0);
  assert.equal((await post('2')).status, 200);
  assert.equal((await setup({ OPEN: '0' }).call('/rest/v1/t')).status, 503);
  const busy = setup({ DATA_LIMIT: { limit: async () => ({ success: false }) } });
  assert.equal((await busy.call('/rest/v1/t')).status, 429);
});

test('answers preflight itself and lets the login redirect through without a key', async () => {
  const { sent, call } = setup();
  assert.equal((await call('/rest/v1/t', { method: 'OPTIONS', headers: {} })).status, 204);
  assert.equal(sent.length, 0);
  assert.equal((await call('/auth/v1/authorize?provider=google', { headers: {} })).status, 200);
});
