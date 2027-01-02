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

test('opens storage objects only, with signed reads needing no key', async () => {
  const { sent, call } = setup();
  const signed = '/storage/v1/object/sign/club-media/p-1.jpg?token=t';
  for (const method of ['GET', 'HEAD']) assert.equal((await call(signed, { method, headers: {} })).status, 200);
  assert.equal(sent[0].url, `http://127.0.0.1:8000${signed}`);
  assert.equal((await call(signed, { headers: { apikey: 'sb_secret_x' } })).status, 401);
  assert.equal((await call(signed, { headers: { authorization: 'Bearer sb_secret_x' } })).status, 401);
  for (const [path, method] of [[signed, 'POST'], [signed, 'DELETE'], ['/storage/v1/object/sign/club-media/p-1.jpg', 'GET'], ['/storage/v1/object/sign/club-media?token=t', 'GET'], ['/storage/v1/object/club-media/p-1.jpg?token=t', 'GET'], ['/storage/v1/object/%73ign/club-media/p-1.jpg?token=t', 'GET']]) {
    assert.equal((await call(path, { method, headers: {} })).status, 401, `${method} ${path}`);
  }
  assert.equal(sent.length, 2);
  assert.equal((await call('/storage/v1/object/login-board-media/%EA%B3%B5%EC%A7%80%20%25.pdf')).status, 200);
  assert.equal((await call('/storage/v1/object/list/login-board-media', { method: 'POST' })).status, 200);
});

test('refuses other storage routes and path tricks', async () => {
  const { sent, call } = setup();
  for (const path of ['/storage/v1/bucket', '/storage/v1/s3', '/storage/v1/upload/resumable', '/storage/v1/object', '/storage/v1/object/', '/storage/v1/object//a', '/storage/v1/object/b//a', '/storage/v1/object/b/a/',
    '/storage/v1/object/../bucket', '/storage/v1/object/%2e%2e/bucket', '/storage/v1/object/b/..%2f..%2fbucket', '/storage/v1/object/b/a%2Fb', '/storage/v1/object/b/a%5Cb', '/storage/v1/object/b/%00', '/storage/v1/object/b/%zz',
    '/storage/v1/object\\..\\bucket', '/Storage/v1/object/b/a']) {
    assert.equal((await call(path)).status, 404, path);
  }
  assert.equal(sent.length, 0);
});

test('allows larger bodies on storage only, and never without a length', async () => {
  const { call } = setup();
  const post = (path, length) => call(path, { method: 'POST', body: 'x', headers: { apikey: KEY, ...(length ? { 'content-length': length } : {}) } });
  assert.equal((await post('/storage/v1/object/club-media/a.jpg', '11000000')).status, 200);
  assert.equal((await post('/storage/v1/object/club-media/a.jpg', '11000001')).status, 413);
  assert.equal((await post('/storage/v1/object/club-media/a.jpg')).status, 411);
  assert.equal((await post('/rest/v1/t', '2000001')).status, 413);
});

test('stored files cannot run as documents on the gateway origin', async () => {
  const serve = (type) => setup({ ORIGIN: { fetch: async () => new Response('x', { headers: { 'content-type': type, 'cache-control': 'max-age=3600' } }) } });
  const path = '/storage/v1/object/sign/b/a?token=t';
  for (const type of ['text/html', 'image/svg+xml', 'image/jpeg']) {
    const res = await serve(type).call(path, { headers: {} });
    assert.equal(res.headers.get('content-security-policy'), 'sandbox', type);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal((await serve('application/pdf').call(path, { headers: {} })).headers.get('content-security-policy'), null);
  assert.equal((await serve('text/html').call('/rest/v1/t')).headers.get('content-security-policy'), null);
});

test('answers preflight itself and lets the login redirect through without a key', async () => {
  const { sent, call } = setup();
  assert.equal((await call('/rest/v1/t', { method: 'OPTIONS', headers: {} })).status, 204);
  const allowed = (await call('/storage/v1/object/club-media/a.jpg', { method: 'OPTIONS', headers: {} })).headers.get('access-control-allow-headers').split(', ');
  for (const name of ['authorization', 'apikey', 'x-client-info', 'content-type', 'cache-control', 'x-upsert', 'x-metadata']) assert.ok(allowed.includes(name), name);
  assert.equal(sent.length, 0);
  assert.equal((await call('/auth/v1/authorize?provider=google', { headers: {} })).status, 200);
});
