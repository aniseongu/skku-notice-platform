import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// 실제 빌드 기준 새로고침 캡처(CAPS=<폴더>). 가짜 Supabase(mock-cap)로 로그인한 계정을 흉내 낸다.
const SIZES = [{ n: '360', w: 360, h: 740 }, { n: '412', w: 412, h: 900 }, { n: '768', w: 768, h: 1024 }, { n: '1024', w: 1024, h: 768 }, { n: '1440', w: 1440, h: 900 }];
const KEY = 'sb-mock-cap-auth-token';
const session = () => ({ access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000,
  user: { id: 'a', aud: 'authenticated', role: 'authenticated', email: 'a@example.com', app_metadata: {}, user_metadata: { name: 'a' }, created_at: '2026-01-01T00:00:00Z' } });

async function mock(page: Page, delay: number) {
  const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
  const list = Array.isArray(feed) ? feed : feed.notices;
  const generated = new Date(Date.now() - 600000).toISOString();
  await page.route('https://mock-cap.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (body: unknown, status = 200) => route.fulfill({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const p = url.pathname;
    if (p.startsWith('/auth/v1/')) return json({});
    if (p.startsWith('/functions/v1/')) return json({});
    if (p.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    if (p.endsWith('/rest/v1/platform_sources')) return json([{ id: 'skku-notice01', name: '성대 공지', url: 'https://www.skku.edu', last_success_at: generated }]);
    if (p.endsWith('/rest/v1/platform_notices')) return json(list);
    if (p.endsWith('/rest/v1/user_source_subscriptions')) return json([{ source_id: 'skku-notice01' }]);
    const rpc = p.match(/\/rest\/v1\/rpc\/(.+)$/)?.[1];
    if (rpc === 'my_ai_waiting_notices') return json(list.slice(0, 3).map((n: { id: string }) => n.id));
    return json([]);
  });
}

test('실제 빌드 새로고침 프레임 캡처', async ({ browser }) => {
  test.skip(!process.env.CAPS, 'CAPS 폴더가 있을 때만');
  test.setTimeout(600000);
  const report: string[] = [];
  for (const s of SIZES) for (const scheme of ['light', 'dark'] as const) {
    const ctx = await browser.newContext({ viewport: { width: s.w, height: s.h }, colorScheme: scheme, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.addInitScript(([k, v]) => { localStorage.setItem(k, v); localStorage.setItem('platform:onboarded:a', '1'); }, [KEY, JSON.stringify(session())]);
    await mock(page, 0);
    await page.goto('/');
    await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible({ timeout: 20000 });
    await page.unroute('https://mock-cap.supabase.co/**');
    await page.evaluate(async () => { const dbs = await indexedDB.databases(); for (const d of dbs) if (d.name) indexedDB.deleteDatabase(d.name); });
    await mock(page, 700);
    const t0 = Date.now();
    const reload = page.reload({ waitUntil: 'commit' });
    const shot = (label: string) => page.screenshot({ path: `${process.env.CAPS}/real-${s.n}-${scheme}-${label}.png` }).catch(() => {});
    await page.waitForTimeout(120); await shot('a-first');
    await page.waitForTimeout(Math.max(0, 900 - (Date.now() - t0))); await shot('b-loading');
    // 목록 첫 행이 보이고 y가 두 프레임 연속 같을 때 최종 프레임을 찍는다.
    const row = page.locator('notice-rows-screen a.row').first();
    await row.waitFor({ state: 'visible', timeout: 30000 });
    const ys = await page.evaluate(() => new Promise<number>((resolve) => { let prev = -1, same = 0; const tick = () => { const el = document.querySelector('notice-rows-screen a.row'); const y = el ? Math.round(el.getBoundingClientRect().top) : -2; same = y === prev ? same + 1 : 0; prev = y; if (same >= 2) resolve(y); else requestAnimationFrame(tick); }; tick(); }));
    await page.waitForTimeout(300);
    await shot('d-final');
    const px = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    report.push(`${s.n} ${scheme} final y=${ys} t=${Date.now() - t0}ms htmlBg=${px}`);
    await reload.catch(() => {}); await ctx.close();
  }
  console.log(report.join('\n'));
});
