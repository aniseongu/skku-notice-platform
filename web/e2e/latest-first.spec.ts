import { test, expect } from '@playwright/test';
import { fastEntryFixture, plainNotice, school, switchAccount } from './fixtures/fast-entry.mjs';

for (const slow of [false, true]) {
  test(`new rows wait for a tap without moving the current row, slow reopen=${slow}`, async ({ page }) => {
    const fixture = await fastEntryFixture(page);
    await page.goto('/');
    const rows = page.locator('notice-rows-screen a.row');
    await expect(rows.first()).toBeVisible();
    await page.waitForFunction(async () => !!(await (await import('/src/list-cache.ts')).loadListCache('A')));
    let release!: () => void;
    fixture.settings.feedGate = new Promise<void>(resolve => { release = resolve; });
    fixture.settings.additionalNotices = [plainNotice(`${school}/555`, school, '방금 올라온 새 공지')];
    let top: number;
    try {
      if (slow) {
        await page.reload();
        await expect(page.locator('.updated').first()).toHaveText('새 공지 확인 중');
      } else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(rows.first()).toBeVisible();
      top = (await rows.first().boundingBox())!.y;
    } finally { release(); }
    const show = page.getByRole('button', { name: '새 공지 보기' });
    await expect(show).toBeVisible();
    await expect(rows.filter({ hasText: '방금 올라온 새 공지' })).toHaveCount(0);
    expect(Math.abs((await rows.first().boundingBox())!.y - top)).toBeLessThan(2);
    const calls = fixture.requests.filter(r => r.endpoint === 'platform_notices').length;
    await show.click();
    await expect(rows.filter({ hasText: '방금 올라온 새 공지' })).toHaveCount(1);
    expect(fixture.requests.filter(r => r.endpoint === 'platform_notices')).toHaveLength(calls);
  });
}

test('switching accounts ignores a late full feed and cannot restore its cache', async ({ page }) => {
  const fixture = await fastEntryFixture(page, { signature: { total: 3, latest: new Date().toISOString() } });
  let release!: () => void;
  fixture.settings.feedGate = new Promise<void>(resolve => { release = resolve; });
  fixture.settings.additionalNotices = [plainNotice(`${school}/556`, school, 'A 계정 때 받은 새 공지')];
  try {
    await page.goto('/');
    await expect.poll(() => fixture.requests.some(r => r.endpoint === 'platform_notices')).toBe(true);
    fixture.settings.feedGate = undefined;
    fixture.settings.additionalNotices = [];
    await switchAccount(page, 'B');
    await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  } finally { release(); }
  await page.waitForTimeout(300);
  await expect(page.getByText('A 계정 때 받은 새 공지')).toHaveCount(0);
  expect(await page.evaluate(async () => (await import('/src/list-cache.ts')).loadFeedMemo('A'))).toBeNull();
});

test('a newly judged notice and tab count wait for the same tap', async ({ page }) => {
  const fixture = await fastEntryFixture(page, { hasKey: true });
  await page.goto('/');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  const count = () => page.evaluate(() => document.querySelector('notice-app')!.controller.tabCount('all'));
  const before = await count();
  const notice = { ...plainNotice(`${school}/557`, school, '확인을 마친 새 공지'), first_seen: new Date().toISOString() };
  fixture.settings.additionalNotices = [notice];
  const refresh = () => page.evaluate(async () => {
    const app = document.querySelector('notice-app')!.controller;
    await app.refresh(false, false, true);
    await app.mineSync;
  });
  await refresh();
  const show = page.getByRole('button', { name: '새 공지 보기' });
  await expect(show).toHaveCount(0);
  fixture.settings.unrelatedId = notice.id;
  await refresh();
  await expect(show).toBeVisible();
  expect(await count()).toBe(before);
  await expect(rows.filter({ hasText: notice.title })).toHaveCount(0);
  await show.click();
  await expect(rows.filter({ hasText: notice.title })).toHaveCount(1);
  expect(await count()).toBe(before + 1);
});
