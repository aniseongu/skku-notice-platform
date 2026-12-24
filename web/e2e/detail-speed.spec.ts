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
  await page.route('**/rest/v1/rpc/get_notice_body**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== 'POST' || request.postDataJSON()?.p_id !== id || !url.searchParams.get('select')?.includes('body')) return route.fallback();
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

test('a prefetched push body paints immediately and is replaced by the current server text', async ({ page }) => {
  const held = gate();
  await fastEntryFixture(page, { feedGate: held.promise });
  await page.goto('/favicon.svg');
  await page.evaluate(async id => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('keyval-store');
      request.onupgradeneeded = () => request.result.createObjectStore('keyval');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction('keyval', 'readwrite');
    tx.objectStore('keyval').put({ items: { [id]: { at: Date.now() - 3600000, row: {
      id, source_id: 'skku-notice01', source_name: '성대 공지', title: '예전 제목', url: 'https://www.skku.edu/example',
      posted_on: '2026-12-14', body: '알림에 저장된 본문', body_html: '<p>알림에 저장된 본문</p>',
    } } } }, 'notice-prefetch:v1');
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, id);
  await page.route(/\/rest\/v1\/(platform_notices|rpc\/get_notice_body)/, async route => {
    if (route.request().method() !== 'OPTIONS') await held.promise;
    await route.fallback();
  });
  const rich = page.locator('notice-detail-screen .rich');
  try {
    await page.goto('/?notice=skku-notice01%2F100&push=1');
    await expect(rich).toContainText('알림에 저장된 본문');
    held.release();
    await expect(rich).toContainText('목록 공지 본문이에요.');
    await expect.poll(() => cachedBody(page)).toBe('목록 공지 본문이에요.');
  } finally { held.release(); }
});

test('an explicit recruitment closure shows 마감 in list and detail even with a future deadline', async ({ page }) => {
  const id = 'skku-notice01/103';
  await fastEntryFixture(page, { additionalNotices: [{
    id, source_id: 'skku-notice01', article_no: '103', title: '[모집마감] 동계 인턴 모집',
    posted_on: new Date().toISOString().slice(0, 10), url: 'https://www.skku.edu/example', pinned: false,
    deadline: '2099-01-01T14:59:00Z', first_seen: null,
  }] });
  await page.goto('/?tab=all');
  const closed = page.locator(`.row[data-id="${id}"]`);
  await expect(closed.locator('.dday')).toHaveText('마감');
  await closed.click();
  await expect(page.locator('notice-detail-screen .detail-deadline')).toHaveText('마감');
});
