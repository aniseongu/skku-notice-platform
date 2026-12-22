import { test, expect, type Page } from '@playwright/test';

// 관리자 화면 "에브리타임 연결": 상태 확인 → 쿠키 붙여넣기 → 연결하기 → 연결됐어요. 서버는 가짜 주소(mock-admin)로 가로챈다.
const KEY = 'sb-mock-admin-auth-token';
const session = (id: string) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2026-01-01T00:00:00Z' },
});
const COOKIE = '# Netscape HTTP Cookie File\n.everytime.kr\tTRUE\t/\tTRUE\t0\tetsid\tSECRET-ETSID-VALUE';
interface Ops { bodies: Record<string, unknown>[]; auth: string[]; reply: { status: number; body: Record<string, unknown> } }

async function open(page: Page, admin: boolean, state: { connected: boolean }, ops: Ops) {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (url.pathname === '/functions/v1/ops') {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      ops.bodies.push(route.request().postDataJSON()); ops.auth.push(route.request().headers().authorization ?? '');
      if (ops.reply.status === 200) state.connected = true;
      return route.fulfill({ status: ops.reply.status, headers: cors, contentType: 'application/json', body: JSON.stringify(ops.reply.body) });
    }
    if (url.pathname.startsWith('/auth/v1/logout')) return route.fulfill({ status: 204, body: '' });
    if (url.pathname.startsWith('/auth/v1/')) return json({});
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    const rpc = url.pathname.match(/\/rest\/v1\/rpc\/(.+)$/)?.[1];
    if (rpc === 'is_admin') return json(admin);
    if (rpc === 'admin_everytime_status') return json([state.connected
      ? { connected: true, updated_at: ago(60_000), last_success_at: ago(3600_000), last_failure_at: null, last_failure_kind: null, backoff_until: null }
      : { connected: true, updated_at: ago(86400_000), last_success_at: ago(5 * 3600_000), last_failure_at: ago(3600_000), last_failure_kind: 'session', backoff_until: new Date(Date.now() + 5 * 3600_000).toISOString() }]);
    if (rpc?.startsWith('admin_')) return json({ code: 'PGRST202', message: 'function not found' }, 404);
    return json(url.pathname.includes('/rpc/') ? null : []);
  });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session(admin ? 'admin-a' : 'user-a'))]);
  await page.goto('/?api=sample/api/v1&view=settings&section=admin');
}

test('admin: 에브리타임 연결 — 상태 확인, 쿠키 붙여넣기, 연결하기, 연결됐어요', async ({ page }) => {
  const ops: Ops = { bodies: [], auth: [], reply: { status: 200, body: { ok: true } } };
  await open(page, true, { connected: false }, ops);
  const section = page.getByRole('region', { name: '에브리타임 연결' });
  await expect(section).toBeVisible({ timeout: 20000 });
  await expect(section.getByText(/^다시 로그인 필요 ·/)).toBeVisible();
  await expect(section.getByText('쿠키를 붙여 넣으면 누를 수 있어요')).toBeVisible();
  await expect(section.getByText('확인 필요')).toBeVisible();
  await expect(section.getByRole('button', { name: '연결하기' })).toBeDisabled();
  await section.getByRole('textbox', { name: '내보낸 쿠키' }).fill(COOKIE);
  await section.getByRole('button', { name: '연결하기' }).click();
  await expect(section.getByText('연결됐어요')).toBeVisible();
  expect(ops.bodies).toHaveLength(1);
  expect(ops.bodies[0]).toMatchObject({ action: 'everytime_session', text: COOKIE });
  expect(String(ops.bodies[0].userAgent)).toContain('Mozilla');
  expect(ops.auth[0]).toBe('Bearer a.b.c');
  await expect(section.getByRole('textbox', { name: '내보낸 쿠키' })).toHaveValue('');   // 쿠키 글은 바로 지운다
  await expect(section.getByText(/^연결됨 ·/)).toBeVisible();   // 상태를 다시 읽는다
});

test('admin: 직접 입력과 서버 오류 문구', async ({ page }) => {
  const ops: Ops = { bodies: [], auth: [], reply: { status: 400, body: { error: '로그인 정보가 맞지 않아요. 에브리타임에 다시 로그인한 뒤 새로 내보내 주세요.' } } };
  await open(page, true, { connected: false }, ops);
  const section = page.getByRole('region', { name: '에브리타임 연결' });
  await expect(section).toBeVisible({ timeout: 20000 });
  await section.getByRole('button', { name: '직접 입력' }).click();
  await section.getByRole('textbox', { name: 'etsid' }).fill('abc');
  await section.getByRole('textbox', { name: 'x-et-device' }).fill('dev');
  await section.getByRole('button', { name: '연결하기' }).click();
  await expect(section.getByRole('alert')).toContainText('로그인 정보가 맞지 않아요');
  expect(ops.bodies[0]).toMatchObject({ action: 'everytime_session', etsid: 'abc', x_et_device: 'dev' });
  expect(ops.bodies[0]).not.toHaveProperty('text');
  await expect(section.getByRole('textbox', { name: 'etsid' })).toHaveValue('');
});

test('일반 계정에는 에브리타임 연결 구역이 보이지 않는다', async ({ page }) => {
  const ops: Ops = { bodies: [], auth: [], reply: { status: 200, body: { ok: true } } };
  await open(page, false, { connected: false }, ops);
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('region', { name: '에브리타임 연결' })).toHaveCount(0);
  await expect(page.getByText('에브리타임 연결')).toHaveCount(0);
});
