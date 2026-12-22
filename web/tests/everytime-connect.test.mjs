import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOpsRequest, needsLogin, postEverytimeSession } from '../src/admin/everytime-connect.ts';

test('요청 본문: 붙여넣은 글과 직접 입력 둘 다 브라우저 정보를 담는다', () => {
  assert.deepEqual(buildOpsRequest({ text: 'cookie-text' }, 'UA/1'), { action: 'everytime_session', userAgent: 'UA/1', text: 'cookie-text' });
  assert.deepEqual(buildOpsRequest({ etsid: ' abc ', xEtDevice: ' dev ' }, 'UA/1'), { action: 'everytime_session', userAgent: 'UA/1', etsid: 'abc', x_et_device: 'dev' });
});

test('보내기: Bearer 토큰으로 POST하고 쿠키 글을 콘솔에 남기지 않는다', async () => {
  const logs = [];
  const spy = (...args) => logs.push(args.join(' '));
  const saved = { log: console.log, error: console.error, warn: console.warn };
  Object.assign(console, { log: spy, error: spy, warn: spy });
  try {
    let seen;
    const ok = await postEverytimeSession('https://x.test/functions/v1/ops', 'jwt', { text: 'SECRET-COOKIE' }, 'UA', async (url, init) => { seen = { url, init }; return new Response('{"ok":true}', { status: 200 }); });
    assert.deepEqual(ok, { ok: true });
    assert.equal(seen.init.headers.authorization, 'Bearer jwt');
    assert.equal(JSON.parse(seen.init.body).text, 'SECRET-COOKIE');
    const bad = await postEverytimeSession('u', 't', { text: 'SECRET-COOKIE' }, 'UA', async () => new Response('{"error":"로그인 정보가 맞지 않아요."}', { status: 400 }));
    assert.deepEqual(bad, { ok: false, message: '로그인 정보가 맞지 않아요.' });
    const down = await postEverytimeSession('u', 't', { text: 'SECRET-COOKIE' }, 'UA', async () => { throw new Error('SECRET-COOKIE network'); });
    assert.equal(down.ok, false);
    assert.equal(down.message.includes('SECRET'), false);
  } finally { Object.assign(console, saved); }
  assert.equal(logs.some((line) => line.includes('SECRET')), false);
});

test('다시 로그인 필요: 연결 없음, 연결 뒤의 세션 실패만', () => {
  const base = { connected: true, updated_at: '2026-12-22T00:00:00Z', last_success_at: null, last_failure_at: null, last_failure_kind: null, backoff_until: null };
  assert.equal(needsLogin(base), false);
  assert.equal(needsLogin({ ...base, connected: false }), true);
  assert.equal(needsLogin({ ...base, last_failure_kind: 'session', last_failure_at: '2026-12-23T00:00:00Z' }), true);
  assert.equal(needsLogin({ ...base, last_failure_kind: 'session', last_failure_at: '2026-12-21T00:00:00Z' }), false);
  assert.equal(needsLogin({ ...base, last_failure_kind: 'error', last_failure_at: '2026-12-23T00:00:00Z' }), false);
});
