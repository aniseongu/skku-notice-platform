import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

async function mockAccount(page: import('@playwright/test').Page, waitingIds: string[]) {
  await page.route('**/src/auth.ts*', (route) => route.fulfill({ contentType: 'application/javascript', body: `
    const session = () => ({ user: { id: 'a', user_metadata: {} } });
    const chain = (result) => { const q = new Proxy({}, { get(_, prop) { if (prop === 'then') return (resolve, reject) => Promise.resolve(result).then(resolve, reject); return () => q; } }); return q; };
    const query = (table) => {
      const result = () => table === 'user_profiles' ? {data: null, error: {message: 'unavailable'}} : table === 'user_source_subscriptions' ? {data: [{source_id: 'skku-notice01'}], error: null} : {data: [], error: null};
      const q = new Proxy({}, { get(_, prop) { if (prop === 'then') return (resolve) => resolve(result()); if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(result()); return () => q; } });
      return q;
    };
    export const authClient = { auth: { onAuthStateChange(cb) { setTimeout(() => cb('INITIAL_SESSION', session()), 0); return {data: {subscription: {unsubscribe() {}}}}; }, getSession: async () => ({data: {session: session()}}), signOut: async () => ({error: null}) },
      from: query,
      rpc: (name) => { if (name === 'my_ai_waiting_notices') return (async () => { const d = Number(localStorage.getItem('rpc-delay') || 0); if (d) await new Promise((r) => setTimeout(r, d)); return {data: ${JSON.stringify(waitingIds)}, error: null}; })(); return chain({data: [], error: null}); },
      functions: {invoke: async () => ({data: null, error: null})} };
  ` }));
}

// 로그인 상태로 다시 열 때, 계정 정보(AI 대기 집합)가 늦게 와도 첫 목록이 최종 목록과 같아야 한다.
test('cached first paint already hides AI-waiting notices (no late row removal)', async ({ page }) => {
  const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
  const list = Array.isArray(feed) ? feed : feed.notices;
  const waitingIds = list.slice(0, 3).map((n: { id: string }) => n.id);
  await mockAccount(page, waitingIds);
  await page.addInitScript(() => { localStorage.setItem('platform:onboarded:a', '1'); });
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  await page.waitForFunction(async () => { const { loadListCache } = await import('/src/list-cache.ts'); return !!(await loadListCache('a'))?.aiWaiting; });
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  const settled = await rows.count();
  await page.evaluate(() => localStorage.setItem('rpc-delay', '2200'));
  await page.reload();
  await expect(page.getByText('불러오고 있어요', { exact: true })).toBeVisible();
  await page.waitForTimeout(1600);
  await expect(rows).toHaveCount(0);
  await expect(rows.first()).toBeVisible();
  const firstPaint = await rows.count();
  await page.waitForTimeout(2200);
  expect(await rows.count()).toBe(firstPaint);
  expect(firstPaint).toBe(settled);
});

// 기기 저장소가 느려 서버 목록이 저장된 목록보다 먼저 와도, AI가 확인 중인 공지가 잠깐 보였다 사라지면 안 된다(실제로 드물게 실패하던 순서를 고정한다).
test('a live feed that beats the slow device cache does not flash AI-waiting notices', async ({ page }) => {
  const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
  const list = Array.isArray(feed) ? feed : feed.notices;
  await mockAccount(page, list.slice(0, 3).map((n: { id: string }) => n.id));
  await page.addInitScript(() => {
    localStorage.setItem('platform:onboarded:a', '1');
    const w = window as unknown as { __rows: number[] }; w.__rows = [];
    const seen = () => { const n = document.querySelectorAll('notice-rows-screen a.row').length; if (n && w.__rows.at(-1) !== n) w.__rows.push(n); requestAnimationFrame(seen); };
    requestAnimationFrame(seen);
    const delay = Number(localStorage.getItem('idb-delay') || 0); if (!delay) return;
    const own = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess')!;
    Object.defineProperty(IDBRequest.prototype, 'onsuccess', { ...own, set(fn) { own.set!.call(this, fn && ((event: Event) => setTimeout(() => fn.call(this, event), delay))); } });
  });
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  await page.waitForFunction(async () => { const { loadListCache } = await import('/src/list-cache.ts'); return !!(await loadListCache('a'))?.aiWaiting; });
  await page.evaluate(() => { localStorage.setItem('rpc-delay', '2200'); localStorage.setItem('idb-delay', '200'); });
  await page.reload();
  await expect(page.getByText('불러오고 있어요', { exact: true })).toBeVisible();
  await page.waitForTimeout(1600);
  await expect(rows).toHaveCount(0);
  await expect(rows.first()).toBeVisible();
  await page.waitForTimeout(2200);
  expect(await page.evaluate(() => (window as unknown as { __rows: number[] }).__rows)).toHaveLength(1);   // 줄 수가 한 번도 바뀌지 않는다
});

// 휴대폰에서 다시 열 때 머리줄(기준 시각 + AI 확인 전 N건)이 "불러오고 있어요" 한 줄에서 두 줄로 바뀌며 아래가 밀리면 안 된다.
test('cached reopen on a phone does not shift the layout after the header line settles', async ({ page }) => {
  const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
  const list = Array.isArray(feed) ? feed : feed.notices;
  await page.setViewportSize({ width: 360, height: 740 });
  await page.route('**/notices.json*', async (route) => { const r = await route.fetch(); const j = await r.json(); j.generated_at = new Date(Date.now() - 600000).toISOString(); await route.fulfill({ response: r, json: j }); });
  await mockAccount(page, list.slice(0, 3).map((n: { id: string }) => n.id));
  await page.addInitScript(() => {
    localStorage.setItem('platform:onboarded:a', '1');
    const w = window as unknown as { __cls: number }; w.__cls = 0;
    new PerformanceObserver((l) => { for (const e of l.getEntries() as unknown as { hadRecentInput: boolean; value: number }[]) if (!e.hadRecentInput) w.__cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  await page.waitForFunction(async () => { const { loadListCache } = await import('/src/list-cache.ts'); return !!(await loadListCache('a'))?.aiWaiting; });
  await page.evaluate(() => localStorage.setItem('rpc-delay', '2200'));
  await page.reload();
  await expect(page.getByText('불러오고 있어요', { exact: true })).toBeVisible();
  await page.waitForTimeout(1600);
  await expect(rows).toHaveCount(0);
  await expect(rows.first()).toBeVisible();
  await expect(page.locator('.updated.waiting')).toContainText('AI 확인 전 3건');
  await page.waitForTimeout(2200);
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.001);
});
