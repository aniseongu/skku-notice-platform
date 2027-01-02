import { test, expect, type Page } from '@playwright/test';

// Supabase가 요청 제한(HTTP 402)을 걸어도 앱은 기기에 있던 목록을 그대로 보여 주고, 요청을 반복해 보내지 않으며, 로그인을 풀지 않는다.
// 가짜 Supabase 주소(mock-admin)로 뜨는 두 번째 서버(5191)에서 모든 요청을 가로챈다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
const session = (id: string, expiresInSec = 36000) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: expiresInSec, expires_at: Math.floor(Date.now() / 1000) + expiresInSec,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2027-02-01T00:00:00Z' },   // 약관 안내(policy-notice.spec)가 뜨지 않는 새 계정
});

type State = { readAttempts: number; serverRead: Map<string, number>; user?: string; restricted: boolean; hits: number; rejected: number; reads: number; refreshes: number };
async function mock(page: Page, state: State) {
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
    state.hits += 1;
    if (url.pathname.startsWith('/auth/v1/token')) state.refreshes += 1;
    if (url.pathname.endsWith('/rest/v1/rpc/set_notice_read_v2')) state.readAttempts += 1;   // 제한 중이어도 네트워크에 닿은 시도는 모두 센다
    if (state.restricted) { state.rejected += 1; return route.fulfill({ status: 402, headers: cors, contentType: 'application/json', body: JSON.stringify({ message: 'Service restricted' }) }); }
    if (url.pathname.endsWith('/rest/v1/rpc/set_notice_read_v2')) {
      state.reads += 1;
      const body = JSON.parse(route.request().postData() ?? '{}') as { p_notice_id?: string };
      if (body.p_notice_id) state.serverRead.set(body.p_notice_id, state.reads);
      return json(state.reads);
    }
    if (url.pathname.endsWith('/rest/v1/user_notice_states') && state.serverRead.size) return json([...state.serverRead].map(([notice_id, rev]) => ({ notice_id, read_at: new Date().toISOString(), read_rev: rev, is_saved: false, saved_rev: 0 })));
    if (url.pathname.startsWith('/functions/v1/')) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{}' });
    if (url.pathname.startsWith('/auth/v1/token')) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(session(state.user ?? 'restricted-user')) });
    if (url.pathname.startsWith('/auth/v1/')) return json({});
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    if (url.pathname.endsWith('/rest/v1/user_source_subscriptions')) return json([{ source_id: 'skku-notice01' }]);
    if (url.pathname.includes('/rest/v1/rpc/')) return json({ code: 'PGRST202', message: 'function not found' }, 404);
    return json([]);
  });
}

test('402 from Supabase: cached list stays, requests stop, session survives, read writes stay queued', async ({ page }) => {
  test.setTimeout(60000);
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: false, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state);
  await page.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    localStorage.setItem('platform:onboarded:restricted-user', '1');
  }, [KEY, JSON.stringify(session('restricted-user'))]);
  const rows = page.locator('notice-rows-screen a.row');
  await page.goto('/?api=sample/api/v1');
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect.poll(() => page.evaluate(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    return !!(await loadListCache('restricted-user'));
  }), { timeout: 20000 }).toBe(true);

  // 제한이 걸리고 공개 피드도 받을 수 없는 상태에서 다시 연다.
  state.restricted = true; state.hits = 0;
  await page.route('**/sample/api/v1/notices.json', (route) => route.abort());
  await page.reload();
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(3000);
  const afterBurst = state.hits;
  expect(afterBurst).toBeLessThanOrEqual(40);
  expect(state.rejected).toBeGreaterThanOrEqual(1);   // 제한 응답(402)을 실제로 받았다

  // 직접 하는 조작(읽음)은 기기에 남고, 자동 새로고침 신호(탭이 다시 보임)는 요청을 만들지 않는다.
  await expect(rows.first()).toBeVisible();
  await rows.first().click();   // 휴대폰에서는 상세가 열리고 목록이 가려진다
  for (let i = 0; i < 5; i += 1) {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(500);
  }
  await page.waitForTimeout(15000);
  expect(state.hits - afterBurst).toBeLessThanOrEqual(2);

  expect(await page.evaluate((key) => !!localStorage.getItem(key), KEY)).toBe(true);
  await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
});

test('402 + expired access token on reopen: cached list shows (not the login screen), queued read is sent once after recovery', async ({ page }) => {
  test.setTimeout(90000);
  const state: State = { readAttempts: 0, serverRead: new Map(), user: 'expired-user', restricted: false, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state);
  await page.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    localStorage.setItem('platform:onboarded:expired-user', '1');
  }, [KEY, JSON.stringify(session('expired-user'))]);
  const rows = page.locator('notice-rows-screen a.row');
  await page.goto('/?api=sample/api/v1');
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect.poll(() => page.evaluate(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    return !!(await loadListCache('expired-user'));
  }), { timeout: 20000 }).toBe(true);

  // 토큰이 이미 만료된 채로 제한 중에 다시 연다: 갱신 요청이 402로 막힌다.
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(session('expired-user', -3600))] as const);
  state.restricted = true; state.hits = 0; state.rejected = 0; state.refreshes = 0;
  await page.route('**/sample/api/v1/notices.json', (route) => route.abort());
  await page.reload();
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
  expect(state.refreshes).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate((key) => !!localStorage.getItem(key), KEY)).toBe(true);

  // 읽음은 기기에 남는다.
  await rows.first().click();
  await page.waitForTimeout(1500);
  const queueKey = 'platform:user:expired-user:read-queue';
  const queued = await page.evaluate((k) => Object.keys(JSON.parse(localStorage.getItem(k) ?? '{}')), queueKey);
  expect(queued.length).toBe(1);   // 누른 공지의 읽음이 기기에 남았다
  expect(state.readAttempts).toBe(0);   // 제한 중에는 네트워크에 한 번도 닿지 않았다

  // 제한이 풀렸다: 직접 새로고침에 해당하는 시험 창을 열고, 읽기 요청 하나가 통과하면 대기 중이던 읽음이 한 번만 올라간다.
  state.restricted = false;
  await page.unroute('**/sample/api/v1/notices.json');
  await page.evaluate(async () => {
    const { restriction } = await import('/src/service-restriction.ts');
    restriction.probe();
  });
  for (let i = 0; i < 4; i += 1) {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(1500);
  }
  await expect.poll(() => state.reads, { timeout: 20000 }).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(4000);
  expect(state.readAttempts).toBe(1);
  expect(state.reads).toBe(1);
  expect([...state.serverRead.keys()]).toEqual(queued);   // 누른 그 공지가 올라갔다
  expect(await page.evaluate((k) => Object.keys(JSON.parse(localStorage.getItem(k) ?? '{}')), queueKey)).toEqual([]);   // 올라간 뒤 대기열에서 빠졌다
  await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
});

test('402 from Supabase: pressing login explains the stop on our page instead of leaving for an error page', async ({ page }) => {
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: true, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state);
  let left = false;
  page.on('request', (request) => { if (request.url().includes('/auth/v1/authorize')) left = true; });
  await page.goto('/?api=sample/api/v1');
  const login = page.getByRole('button', { name: 'Google로 계속하기' }).first();
  await login.click();
  await expect(page.getByRole('alert').filter({ hasText: '서비스가 잠시 중단됐습니다' })).toBeVisible();
  await expect(login).toBeEnabled();
  expect(left).toBe(false);
  // 풀린 뒤 다시 누르면 평소처럼 로그인으로 이동한다.
  state.restricted = false;
  await login.click();
  await expect.poll(() => left).toBe(true);
});
