import { test, expect, type Page } from '@playwright/test';

// 관리자 계정에게만 설정 홈에 "관리자" 줄이 보이고, 눌러 열리는 하위 쪽이 관리자 화면을 그대로 보여 주는지 본다.
// 서버는 가짜 Supabase 주소(mock-admin)로 뜨며 모든 요청은 여기서 가로챈다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
const session = (id: string) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2026-01-01T00:00:00Z' },
});
const NOW = Math.floor(Date.now() / 1000);

async function mock(page: Page, admin: boolean) {
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // 연결 키 확인 함수는 다른 주소라 CORS 사전 요청부터 답해야 설정이 5초 상한까지 기다리지 않는다.
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (url.pathname.startsWith('/functions/v1/')) return route.fulfill({ status: route.request().method() === 'OPTIONS' ? 204 : 200, headers: cors, contentType: 'application/json', body: route.request().method() === 'OPTIONS' ? '' : '{}' });
    if (url.pathname.startsWith('/auth/v1/logout')) return route.fulfill({ status: 204, body: '' });
    if (url.pathname.startsWith('/auth/v1/')) return json({});
    // 첫 설정 창이 설정 화면을 가리지 않도록 프로필 표는 아직 없는 것으로 답한다(앱은 이때 첫 설정을 띄우지 않는다).
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    const rpc = url.pathname.match(/\/rest\/v1\/rpc\/(.+)$/)?.[1];
    if (rpc === 'is_admin') return json(admin);
    if (rpc === 'admin_overview') return json({ users_total: 42, users_new_7d: 3, active_1d: 5, active_7d: 12, active_30d: 20, onboarded: 30, push_users: 9, push_devices: 11, ai_key_users: 4, reported_posts: 0, board_requests_open: 0, feedback_7d: 0 });
    if (rpc === 'admin_ops_status') return json({ server: null, ocr: { pending: 0, failed: 0, failed_permanent: 3, failed_retry: 1, image_only_7d: 5, ready: 1, tried_1h: 0 }, ai: { judged_1h: 0, judged_24h: 0, graduation_pending: 0, key_errors_24h: 0, keys_active: 1 }, push: { sent_24h: 0, not_sent_24h: 0 }, notices: { new_24h: 0, total: 0 }, stale_sources: [] });
    if (rpc === 'admin_ops_timeseries') return json({ hours: 6, server: Array.from({ length: 30 }, (_, i) => [NOW - (30 - i) * 60, 40 + (i % 7), 5, 0.3 + (i % 5) / 10]), hourly: Array.from({ length: 24 }, (_, i) => [NOW - (24 - i) * 3600, i % 5, i % 3, i % 4, i % 6]) });
    if (rpc === 'admin_server_recent') return json([]);
    if (rpc === 'admin_list_users') return json([{ user_id: 'u1', email: 'a@example.com', name: '김성대', created_at: '2026-01-01T00:00:00Z', last_sign_in_at: null, last_active_at: null, onboarded: true, department: '소프트웨어학과', subscriptions: 2, devices: 1, saved: 3, ai_providers: ['gemini', 'groq'], ai_key_error: true, total: 1 }]);
    if (rpc?.startsWith('admin_list_')) return json([]);
    return json(url.pathname.includes('/rpc/') ? null : []);
  });
}
async function open(page: Page, user: string, admin: boolean, path = '/?api=sample/api/v1&view=settings') {
  await mock(page, admin);
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session(user))]);
  await page.goto(path);
  await settled(page);
}
// 계정 정보를 다 받기 전까지(최대 5초) 설정은 숨겨 두므로 첫 확인만 넉넉히 기다린다.
async function settled(page: Page) { await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible({ timeout: 15000 }); }
const row = (page: Page) => page.getByRole('link', { name: /^관리자/ });
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test('normal account: no admin row, and the admin address falls back to settings home', async ({ page }) => {
  await open(page, 'user-a', false);
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible();
  await expect(row(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '운영', exact: true })).toHaveCount(0);
  await page.goto('/?api=sample/api/v1&view=settings&section=admin');
  await settled(page);
  await expect(page.getByRole('tab', { name: '사용자' }).or(page.getByRole('radio', { name: '사용자' }))).toHaveCount(0);
});

test('admin account: row opens the console in the settings frame, back returns in one step', async ({ page }) => {
  await open(page, 'admin-a', true);
  await expect(row(page)).toBeVisible();
  await row(page).click();
  await expect(page).toHaveURL(/view=settings&section=admin/);
  await expect(page.getByRole('heading', { name: '관리자', level: 1 })).toBeVisible();
  const users = page.getByRole('radio', { name: '사용자' });
  await expect(users).toBeVisible();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect(page.getByText('OCR 건너뜀')).toBeVisible();
  // PC에서는 본 사이트의 사이드바가 그대로 남아 있어야 한다(관리자 CSS가 본 사이트 반응형 규칙을 덮으면 사라진다).
  if (test.info().project.name === 'admin-desktop') await expect(page.getByRole('complementary', { name: '탐색' })).toBeVisible();
  await noOverflow(page);
  await users.click();
  await expect(page.getByText('김성대')).toBeVisible();
  await expect(page.getByText('Gemini', { exact: true })).toBeVisible();
  await expect(page.getByText('Groq', { exact: true })).toBeVisible();
  await expect(page.getByText('키 오류')).toBeVisible();
  await expect(page).toHaveURL(/tab=users/);
  await page.goBack();                                   // 탭은 주소만 바꿔 기록을 쌓지 않으므로 한 번에 설정 홈
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible();
  await expect(row(page)).toBeVisible();
});

test('logging out hides the row, and a non-admin account that signs in next never sees it', async ({ page }) => {
  await open(page, 'admin-a', true);
  await expect(row(page)).toBeVisible();
  await page.getByRole('button', { name: '이 기기에서 로그아웃' }).click();
  await expect(row(page)).toHaveCount(0);
  await page.unroute('https://mock-admin.supabase.co/**');
  await mock(page, false);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(session('user-b'))]);
  await page.goto('/?api=sample/api/v1&view=settings');
  await settled(page);
  await expect(row(page)).toHaveCount(0);
});
