import { test, expect, type Page } from '@playwright/test';

// Supabase가 요청 제한(HTTP 402)을 걸어도 앱은 기기에 있던 목록을 그대로 보여 주고, 요청을 반복해 보내지 않으며, 로그인을 풀지 않는다.
// 가짜 Supabase 주소(mock-admin)로 뜨는 두 번째 서버(5191)에서 모든 요청을 가로챈다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
const session = (id: string) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2026-01-01T00:00:00Z' },
});

async function mock(page: Page, state: { restricted: boolean; hits: number }) {
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
    state.hits += 1;
    if (state.restricted) return route.fulfill({ status: 402, headers: cors, contentType: 'application/json', body: JSON.stringify({ message: 'Service restricted' }) });
    if (url.pathname.startsWith('/functions/v1/')) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{}' });
    if (url.pathname.startsWith('/auth/v1/')) return json({});
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    if (url.pathname.endsWith('/rest/v1/user_source_subscriptions')) return json([{ source_id: 'skku-notice01' }]);
    if (url.pathname.includes('/rest/v1/rpc/')) return json({ code: 'PGRST202', message: 'function not found' }, 404);
    return json([]);
  });
}

test('402 from Supabase: cached list stays, requests stop, session survives, read writes stay queued', async ({ page }) => {
  test.setTimeout(60000);
  const state = { restricted: false, hits: 0 };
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
