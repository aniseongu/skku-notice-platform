import { expect, test, type Page } from '@playwright/test';

// 지금 쓰는 기기를 지우는 실제 흐름: 서버 행 삭제 → 구독 해제 → 스위치 꺼짐 → 다시 켜면 새로 등록.
const userId = 'device-a';
const endpoint = 'https://push.example.test/this-device';
const vapid = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');

async function mock(page: Page) {
  const state = { failDelete: true, rows: [{ id: 'row-1', endpoint, device_name: '내 노트북', canvas_mode: 'off', created_at: '2026-01-01' }] };
  const expires_at = Math.floor(Date.now() / 1000) + 3600;
  const claims = Buffer.from(JSON.stringify({ sub: userId, exp: expires_at })).toString('base64url');
  const session = { access_token: `e30.${claims}.Zml4dHVyZQ`, refresh_token: 'fixture', expires_at, token_type: 'bearer', user: { id: userId, aud: 'authenticated', email: 'device@example.test', user_metadata: {} } };
  await page.addInitScript(({ session, userId, endpoint }) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('sb-127-auth-token', JSON.stringify(session));
      localStorage.setItem(`platform:onboarded:${userId}`, '1');
      localStorage.setItem('platform:push-owner', userId);
      localStorage.setItem('platform:push-endpoint', endpoint);
      sessionStorage.setItem('seeded', '1');
    }
    let current: unknown = null;
    const make = (url: string) => ({ endpoint: url, options: {}, toJSON: () => ({ endpoint: url, keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: async () => { current = null; return true; } });
    current = make(endpoint);
    const registration = { pushManager: { getSubscription: async () => current, subscribe: async () => (current = make(`${endpoint}-new`)) }, getNotifications: async () => [], update: async () => undefined, addEventListener: () => undefined };
    Object.defineProperty(navigator, 'serviceWorker', { value: { ready: Promise.resolve(registration), getRegistration: async () => registration, register: async () => registration, addEventListener: () => undefined, removeEventListener: () => undefined, controller: null } });
    Object.defineProperty(window, 'PushManager', { value: function PushManager() {} });
    Object.defineProperty(window, 'Notification', { value: { permission: 'granted', requestPermission: async () => 'granted' } });
  }, { session, userId, endpoint });
  await page.route(/\/src\/auth\.ts$/, (route) => route.fulfill({ contentType: 'text/javascript', body: `
    export { createAuthClient } from '/src/auth.ts?fixture';
    import { createAuthClient } from '/src/auth.ts?fixture';
    export const authClient = createAuthClient(location.origin, 'sb_publishable_fixture');
  ` }));
  await page.route('**/push-config.json', (route) => route.fulfill({ json: { vapidPublicKey: vapid } }));
  await page.route('**/rest/v1/**', async (route) => {
    const request = route.request(), url = new URL(request.url());
    const table = url.pathname.split('/').at(-1);
    let json: object | number | null = [];
    if (table === 'user_push_subscriptions') {
      const eq = (name: string) => url.searchParams.get(name)?.slice(3);
      const match = (row: { id: string; endpoint: string }) => (!eq('id') || row.id === eq('id')) && (!eq('endpoint') || row.endpoint === eq('endpoint'));
      if (request.method() === 'DELETE') {
        if (state.failDelete) return route.fulfill({ status: 500, json: { message: 'fail' } });
        state.rows = state.rows.filter((row) => !match(row));
      } else if (request.method() === 'POST') {
        state.rows.push({ id: 'row-2', canvas_mode: 'reminders', created_at: '2026-01-02', ...(request.postDataJSON() as { endpoint: string; device_name: string }) });
      } else if (request.method() === 'GET') {
        const found = state.rows.filter(match);
        json = (request.headers().accept ?? '').includes('vnd.pgrst.object') || eq('endpoint') ? (found[0] ?? null) : found;
        if (json === null) return route.fulfill({ json: [] });
      }
    } else if (table === 'user_profiles') json = { programs: [{ college: '경영대학', department: '경영학과' }], year: 3, semester: 1, enrollment_status: '재학', military_service: '해당 없음', university_3p_internship_selected: false, dept_internship_done: false, university_3p_internship_done: false, onboarded_at: '2026-01-01' };
    else if (table === 'user_preferences') json = { keywords: [], board_order: [], saved_order: [] };
    else if (table === 'user_ai_preferences') json = { ai_enabled: true };
    else if (table === 'my_byok_backfill_count') json = 0;
    else if (table?.startsWith('user_')) json = null;
    await route.fulfill({ json });
  });
  return state;
}

test('지금 쓰는 기기도 지울 수 있고, 지우면 알림이 꺼지며 다시 켜면 등록한다', async ({ page }) => {
  const state = await mock(page);
  await page.goto('/?api=sample/api/v1&view=settings&section=notifications');
  const toggle = page.getByRole('switch', { name: '이 기기 알림' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  const row = page.locator('.device-list li', { hasText: '내 노트북' });
  await expect(row).toContainText('이 기기');
  const remove = async () => {
    await row.getByRole('button', { name: '내 노트북 지우기', exact: true }).click();
    await expect(row).toContainText('이 기기를 지우면 이 기기의 알림이 꺼집니다');
    await row.getByRole('button', { name: '내 노트북 지우기 확인' }).click();
  };
  await remove();
  await expect(page.getByRole('alert').filter({ hasText: '기기를 지우지 못했습니다' })).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  state.failDelete = false;
  await remove();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(row).toHaveCount(0);
  expect(await page.evaluate(() => [Object.entries(localStorage).find(([key]) => /^platform:user:.+:push-off$/.test(key))?.[1], localStorage.getItem('platform:push-owner')])).toEqual(['1', null]);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('region', { name: '알림 켜기' })).toHaveCount(0);
  expect(state.rows).toEqual([]);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => state.rows.map((r) => r.endpoint)).toEqual([`${endpoint}-new`]);
});
