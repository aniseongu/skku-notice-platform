import assert from 'node:assert/strict';
import test from 'node:test';
import { decryptSecret, importSessionKey } from '../../supabase/functions/ops/crypto.ts';
import { cookieHeader, fromFields, parseCookieText, validateSession } from '../../supabase/functions/ops/everytime.ts';
import { handle, SESSION_AAD } from '../../supabase/functions/ops/handler.ts';

const SECRET = 'a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s';
const ORIGIN = 'https://skku-notice-platform.pages.dev';
const SID = 'SIDVALUE-abc123xyz', DEV = 'DEVICEVALUE-987';

const netscape = [
  '# Netscape HTTP Cookie File',
  `.everytime.kr\tTRUE\t/\tTRUE\t1893456000\tetsid\t${SID}`,
  `#HttpOnly_.everytime.kr\tTRUE\t/\tTRUE\t1893456000\tx-et-device\t${DEV}`,
  '.everytime.kr\tTRUE\t/\tFALSE\t0\t_ga\tGA1.2.junk',
  `.evil-everytime.kr\tTRUE\t/\tTRUE\t0\tetsid\tATTACKER`,
  `.example.com\tTRUE\t/\tTRUE\t0\tx-et-device\tOTHERDOMAIN`,
].join('\n');

test('parses cookies.txt, ignoring other cookies and look-alike domains', () => {
  assert.deepEqual(parseCookieText(netscape), { etsid: SID, device: DEV });
  assert.equal(cookieHeader(parseCookieText(netscape)), `etsid=${SID}; x-et-device=${DEV}`);
  assert.equal(parseCookieText(netscape.replace(/\t/g, '    ')) ?.etsid, SID); // 탭이 공백으로 바뀐 붙여 넣기
});

test('parses JSON exports (array and {cookies}) and ignores other names', () => {
  const list = [{ domain: '.everytime.kr', name: 'etsid', value: SID }, { domain: 'everytime.kr', name: 'x-et-device', value: DEV },
    { domain: '.everytime.kr', name: 'other', value: 'zzz' }, { domain: 'evil.com', name: 'etsid', value: 'bad' }];
  assert.deepEqual(parseCookieText(JSON.stringify(list)), { etsid: SID, device: DEV });
  assert.deepEqual(parseCookieText(JSON.stringify({ cookies: list })), { etsid: SID, device: DEV });
  assert.equal(parseCookieText('[1,2,"x"]'), null);
});

test('junk, missing etsid, other-domain etsid, header-injection values are rejected', () => {
  for (const bad of ['', '   ', 'hello', '{not json', '[]', '# only comment', `.example.com\tTRUE\t/\tTRUE\t0\tetsid\t${SID}`,
    `.everytime.kr\tTRUE\t/\tTRUE\t0\tetsid\tabc;def`]) assert.equal(parseCookieText(bad), null, bad);
  assert.equal(fromFields('', DEV), null);
  assert.equal(fromFields('a;b', DEV), null);
  assert.equal(fromFields('a\r\nX-Evil: 1', DEV), null);
  assert.equal(fromFields(SID, 'bad;dev'), null);
  assert.deepEqual(fromFields(SID, ''), { etsid: SID, device: null });
  assert.deepEqual(fromFields(` ${SID} `, DEV), { etsid: SID, device: DEV });
});

const xmlOk = '<?xml version="1.0"?><response><article id="1" title="t"/></response>';
const reply = (status, body = '', extra = {}) => ({ ok: status >= 200 && status < 300, status, type: 'basic', text: async () => body, ...extra });

test('validateSession: one request with the right shape; success and failure kinds', async () => {
  const seen = [];
  const run = async (res) => validateSession({ etsid: SID, device: DEV }, 'Mozilla/5.0 TestBrowser', async (url, init) => { seen.push([url, init]); if (res instanceof Error) throw res; return res; });
  assert.equal(await run(reply(200, xmlOk)), 'valid');
  const [url, init] = seen[0];
  assert.equal(url, 'https://api.everytime.kr/find/board/article/list');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers.Origin, 'https://everytime.kr');
  assert.equal(init.headers.Referer, 'https://everytime.kr/');
  assert.equal(init.headers['User-Agent'], 'Mozilla/5.0 TestBrowser');
  assert.equal(init.headers['Accept-Language'], 'ko-KR,ko;q=0.9');
  assert.equal(init.headers.Cookie, `etsid=${SID}; x-et-device=${DEV}`);
  assert.equal(init.body, 'id=418760&limit_num=1&start_num=0');
  for (const code of ['0', '-100', '-300', '-400']) assert.equal(await run(reply(200, `<response>${code}</response>`)), 'invalid', code);
  assert.equal(await run(reply(302)), 'invalid');
  assert.equal(await run(reply(0, '', { type: 'opaqueredirect' })), 'invalid');
  assert.equal(await run(reply(401)), 'invalid');
  assert.equal(await run(reply(500)), 'unavailable');
  assert.equal(await run(reply(200, '<response/>')), 'unavailable');
  assert.equal(await run(new Error('network')), 'unavailable');
});

async function setup({ user = 'admin-1', admin = true, verdict = 'valid', allowed = true, saveError = false } = {}) {
  const sessionKey = await importSessionKey(SECRET);
  const calls = { saved: [], cleared: 0, validated: [], rate: [], uas: [] };
  const deps = { sessionKey,
    userFromAuthorization: async (a) => (a === 'Bearer good' ? user : null),
    isAdmin: async () => admin,
    rateLimit: async (u, action, limit) => { calls.rate.push([u, action, limit]); return allowed; },
    validateEverytime: async (c, ua) => { calls.validated.push(c); calls.uas.push(ua); return verdict; },
    saveSecret: async (name, ciphertext, by) => { if (saveError) throw new Error(`boom ${SID}`); calls.saved.push({ name, ciphertext, by }); },
    clearBackoff: async () => { calls.cleared += 1; },
    now: () => new Date('2026-12-22T03:00:00Z') };
  const call = (body, { method = 'POST', auth = 'Bearer good', origin = ORIGIN, headers: extra = {} } = {}) => handle(new Request('https://x/ops', {
    method, headers: { Origin: origin, ...extra, ...(auth ? { Authorization: auth } : {}) }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }), deps);
  return { call, calls, sessionKey };
}

test('admin stores an encrypted session, backoff is cleared, response has no secrets', async () => {
  const t = await setup();
  const res = await t.call({ action: 'everytime_session', text: netscape });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { ok: true, checkedAt: '2026-12-22T03:00:00.000Z' });
  assert.equal(t.calls.saved.length, 1);
  assert.equal(t.calls.saved[0].name, 'everytime');
  assert.equal(t.calls.saved[0].by, 'admin-1');
  assert.equal(t.calls.saved[0].ciphertext.includes(SID), false);
  assert.equal(await decryptSecret(t.sessionKey, SESSION_AAD, t.calls.saved[0].ciphertext), JSON.stringify({ etsid: SID, x_et_device: DEV }));
  await assert.rejects(decryptSecret(t.sessionKey, 'other-aad', t.calls.saved[0].ciphertext));
  assert.equal(t.calls.cleared, 1);
  assert.deepEqual(t.calls.rate[0], ['admin-1', 'everytime_session', 10]);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  // 두 칸 입력
  const two = await t.call({ action: 'everytime_session', etsid: SID, x_et_device: DEV });
  assert.equal(two.status, 200);
  assert.deepEqual(t.calls.validated[1], { etsid: SID, device: DEV });
});

test('non-admin, anonymous, bad origin and bad methods never reach validation or storage', async () => {
  const member = await setup({ admin: false });
  assert.equal((await member.call({ action: 'everytime_session', text: netscape })).status, 403);
  const t = await setup();
  assert.equal((await t.call({ action: 'everytime_session', text: netscape }, { auth: null })).status, 401);
  assert.equal((await t.call({ action: 'everytime_session', text: netscape }, { auth: 'Bearer other' })).status, 401);
  assert.equal((await t.call({ action: 'everytime_session', text: netscape }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await t.call(undefined, { method: 'GET' })).status, 405);
  for (const x of [member, t]) { assert.equal(x.calls.saved.length, 0); assert.equal(x.calls.validated.length, 0); assert.equal(x.calls.cleared, 0); }
  assert.equal(member.calls.rate.length, 0);
});

test('rate limit, bad input and oversized body are refused before any network call', async () => {
  const limited = await setup({ allowed: false });
  assert.equal((await limited.call({ action: 'everytime_session', text: netscape })).status, 429);
  assert.equal(limited.calls.validated.length, 0);
  const t = await setup();
  assert.equal((await t.call({ action: 'everytime_session', text: 'junk' })).status, 400);
  assert.equal((await t.call({ action: 'everytime_session', etsid: 'a;b' })).status, 400);
  assert.equal((await t.call({ action: 'other' })).status, 400);
  assert.equal((await t.call('{bad')).status, 400);
  assert.equal((await t.call({ action: 'everytime_session', text: 'x'.repeat(70 * 1024) })).status, 413);
  assert.equal(t.calls.validated.length, 0);
});

test('invalid or unreachable sessions are not stored and backoff stays', async () => {
  const bad = await setup({ verdict: 'invalid' });
  const res = await bad.call({ action: 'everytime_session', text: netscape });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /로그인 정보가 맞지 않아요/);
  const down = await setup({ verdict: 'unavailable' });
  assert.equal((await down.call({ action: 'everytime_session', text: netscape })).status, 502);
  for (const x of [bad, down]) { assert.equal(x.calls.saved.length, 0); assert.equal(x.calls.cleared, 0); }
});

test('secret values never appear in any response or logged output, even when storage fails', async () => {
  const logs = [];
  const originals = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a) => logs.push(a.join(' '));
  try {
    const t = await setup({ saveError: true });
    const responses = [
      await t.call({ action: 'everytime_session', text: netscape }),
      await t.call({ action: 'everytime_session', etsid: `${SID};x`, x_et_device: DEV }),
      await (await setup({ verdict: 'invalid' })).call({ action: 'everytime_session', text: netscape }),
    ];
    assert.equal(responses[0].status, 500);
    for (const r of responses) { const text = await r.text(); assert.equal(text.includes(SID) || text.includes(DEV), false); }
  } finally { [console.log, console.error, console.warn] = originals; }
  assert.equal(logs.join('\n').includes(SID), false);
});

test('userAgent is validated, forwarded to validation and stored inside the encrypted payload', async () => {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36';
  const t = await setup();
  const res = await t.call({ action: 'everytime_session', text: netscape, userAgent: UA });
  assert.equal(res.status, 200);
  assert.equal(t.calls.uas[0], UA);
  const plain = JSON.parse(await decryptSecret(t.sessionKey, SESSION_AAD, t.calls.saved[0].ciphertext));
  assert.deepEqual(plain, { etsid: SID, x_et_device: DEV, ua: UA });
  assert.equal((await t.call({ action: 'everytime_session', text: netscape })).status, 200);
  assert.equal(t.calls.uas[1], null);
  const before = t.calls.validated.length;
  for (const bad of ['x'.repeat(301), 'a\r\nX-Evil: 1', 123]) {
    assert.equal((await t.call({ action: 'everytime_session', text: netscape, userAgent: bad })).status, 400);
  }
  assert.equal(t.calls.validated.length, before);
});

test('non-ASCII userAgent is dropped, not rejected', async () => {
  const t = await setup();
  assert.equal((await t.call({ action: 'everytime_session', text: netscape, userAgent: '한글 브라우저' })).status, 200);
  assert.equal(t.calls.uas[0], null);
  assert.deepEqual(JSON.parse(await decryptSecret(t.sessionKey, SESSION_AAD, t.calls.saved[0].ciphertext)), { etsid: SID, x_et_device: DEV });
});

test('declared Content-Length over the cap is refused before reading; streams are capped too', async () => {
  const t = await setup();
  const big = await t.call(JSON.stringify({ action: 'everytime_session', text: netscape }), { headers: { 'Content-Length': String(70 * 1024) } });
  assert.equal(big.status, 413);
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 80; i++) c.enqueue(new TextEncoder().encode('x'.repeat(1024))); c.close(); } });
  const res = await handle(new Request('https://x/ops', { method: 'POST', headers: { Origin: ORIGIN, Authorization: 'Bearer good' }, body: stream, duplex: 'half' }),
    { sessionKey: t.sessionKey, userFromAuthorization: async () => 'admin-1', isAdmin: async () => true, rateLimit: async () => true,
      validateEverytime: async () => { throw new Error('should not run'); }, saveSecret: async () => {}, clearBackoff: async () => {} });
  assert.equal(res.status, 413);
  assert.equal(t.calls.validated.length, 0);
});
