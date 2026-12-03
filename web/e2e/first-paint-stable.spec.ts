import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// 로그인 상태로 다시 열 때, 계정 정보(AI 대기 집합)가 늦게 와도 첫 목록이 최종 목록과 같아야 한다.
test('cached first paint already hides AI-waiting notices (no late row removal)', async ({ page }) => {
  const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
  const list = Array.isArray(feed) ? feed : feed.notices;
  const waitingIds = list.slice(0, 3).map((n: { id: string }) => n.id);
  await page.route('**/src/auth.ts*', (route) => route.fulfill({ contentType: 'application/javascript', body: `
    const session = () => ({ user: { id: 'a', user_metadata: {} } });
    const query = (table) => {
      const result = () => table === 'user_profiles' ? {data: null, error: {message: 'unavailable'}} : table === 'user_source_subscriptions' ? {data: [{source_id: 'skku-notice01'}], error: null} : {data: [], error: null};
      const q = new Proxy({}, { get(_, prop) { if (prop === 'then') return (resolve) => resolve(result()); if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(result()); return () => q; } });
      return q;
    };
    export const authClient = { auth: { onAuthStateChange(cb) { setTimeout(() => cb('INITIAL_SESSION', session()), 0); return {data: {subscription: {unsubscribe() {}}}}; }, getSession: async () => ({data: {session: session()}}), signOut: async () => ({error: null}) },
      from: query,
      rpc: async (name) => { if (name === 'my_ai_waiting_notices') { const d = Number(localStorage.getItem('rpc-delay') || 0); if (d) await new Promise((r) => setTimeout(r, d)); return {data: ${JSON.stringify(waitingIds)}, error: null}; } return {data: [], error: null}; },
      functions: {invoke: async () => ({data: null, error: null})} };
  ` }));
  await page.addInitScript(() => { localStorage.setItem('platform:onboarded:a', '1'); });
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  await page.waitForFunction(async () => { const { loadListCache } = await import('/src/list-cache.ts'); return !!(await loadListCache('a'))?.aiWaiting; });
  await expect.poll(() => rows.count()).toBeGreaterThan(0);
  const settled = await rows.count();
  await page.evaluate(() => localStorage.setItem('rpc-delay', '1500'));
  await page.reload();
  await expect(rows.first()).toBeVisible();
  const firstPaint = await rows.count();
  await page.waitForTimeout(2200);
  expect(await rows.count()).toBe(firstPaint);
  expect(firstPaint).toBe(settled);
});
