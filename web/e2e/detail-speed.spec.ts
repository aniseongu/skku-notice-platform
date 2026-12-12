import { test, expect } from '@playwright/test';
import { fastEntryFixture, switchAccount } from './fixtures/fast-entry.mjs';

const id = 'skku-notice01/100';
const row = `.row[data-id="${id}"]`;
function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}
const cachedBody = (page: import('@playwright/test').Page, owner = 'A') => page.evaluate(async ({ id, owner }) => {
  const { loadBodyCache } = await import('/src/body-cache.ts');
  return (await loadBodyCache(owner, { id }, () => true))?.body ?? null;
}, { id, owner });

test('list body paints before slow OCR finishes and the completed body reaches IndexedDB', async ({ page }) => {
  await fastEntryFixture(page);
  await page.addInitScript(() => {
    localStorage.setItem('platform:guest:detail', '0');
    localStorage.setItem('platform:user:A:detail', '0');
  });
  const held = gate(); let started = 0;
  await page.route('**/rest/v1/platform_notice_images**', async route => {
    if (route.request().method() === 'OPTIONS') return route.fallback();
    started++;
    await held.promise;
    await route.fallback();
  });
  try {
    await page.goto('/');
    await page.locator(row).waitFor();
    await page.locator(row).click();
    await expect.poll(() => started).toBeGreaterThan(0);
    // The OCR response is still held; this used to remain in loading until it finished.
    await expect(page.locator('notice-detail-screen .rich')).toContainText('목록 공지 본문이에요.', { timeout: 1500 });
    held.release();
    await expect.poll(() => cachedBody(page)).toBe('목록 공지 본문이에요.');
  } finally { held.release(); }
});

test('reload uses its own persisted body before a held refresh, then updates and clears it on account switch', async ({ page }) => {
  await fastEntryFixture(page);
  await page.addInitScript(() => {
    localStorage.setItem('platform:guest:detail', '0');
    localStorage.setItem('platform:user:A:detail', '0');
  });
  const held = gate(); let block = false;
  await page.route('**/rest/v1/platform_notices**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== 'GET' || url.searchParams.get('id') !== `eq.${id}` || !url.searchParams.get('select')?.includes('body')) return route.fallback();
    if (block) await held.promise;
    const body = block ? '뒤에서 새로 받은 본문이에요.' : '기기에 보관한 본문이에요.';
    await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: {
      id, body, body_html: `<p>${body}</p>`, attachments: [], images: [], fetched_at: block ? '2026-12-12T00:00:01Z' : '2026-12-12T00:00:00Z',
    } });
  });
  try {
    await page.goto('/'); await page.locator(row).click();
    await expect.poll(() => cachedBody(page)).toBe('기기에 보관한 본문이에요.');
    const close = page.getByRole('button', { name: page.viewportSize()!.width < 720 ? '목록으로' : '상세 칸 닫기', exact: true });
    await close.click();
    block = true;
    await page.goto('/'); await page.locator(row).waitFor();
    await page.locator(row).click();
    await expect(page.locator('notice-detail-screen .rich')).toContainText('기기에 보관한 본문이에요.', { timeout: 1500 });
    held.release();
    await expect(page.locator('notice-detail-screen .rich')).toContainText('뒤에서 새로 받은 본문이에요.');
    await expect.poll(() => cachedBody(page)).toBe('뒤에서 새로 받은 본문이에요.');
    await switchAccount(page, 'B');
    await expect.poll(() => cachedBody(page, 'A')).toBe(null);
    await expect.poll(() => cachedBody(page, 'B')).toBe(null);
  } finally { held.release(); }
});
