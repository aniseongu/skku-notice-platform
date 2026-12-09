import { test, expect } from '@playwright/test';
import { fastEntryFixture, plainNotice, school, switchAccount } from './fixtures/fast-entry.mjs';

// 전체 공지 조회가 느려도 최신 일부를 먼저 받아 캐시된 옛 목록에 합쳐 보여 준다.
test('a new notice shows from the latest-rows read before the slow full read finishes', async ({ page }) => {
  const fixture = await fastEntryFixture(page);
  const fresh = plainNotice(`${school}/555`, school, '방금 올라온 새 공지');
  await page.goto('/');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  await page.waitForFunction(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    return !!(await loadListCache('A'));
  });

  let release!: () => void;
  fixture.settings.feedGate = new Promise<void>((resolve) => { release = resolve; });
  fixture.settings.deltaNotices = [fresh];
  fixture.settings.additionalNotices = [fresh];
  try {
    await page.reload();
    await expect(rows.first()).toBeVisible();
    const started = Date.now();
    await expect(page.locator('notice-rows-screen').getByText('방금 올라온 새 공지')).toBeVisible({ timeout: 3_000 });
    console.log(`delta-visible-ms=${Date.now() - started}`);
  } finally {
    release();
  }
  await expect(page.locator('notice-rows-screen').getByText('방금 올라온 새 공지')).toHaveCount(1);
});

test('a late latest-rows reply from the previous account is ignored after switching accounts', async ({ page }) => {
  const fixture = await fastEntryFixture(page);
  const fresh = plainNotice(`${school}/556`, school, 'A 계정 때 받은 새 공지');
  await page.goto('/');
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  await page.waitForFunction(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    return !!(await loadListCache('A'));
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  fixture.settings.deltaNotices = [fresh];
  fixture.settings.deltaGate = (owner: string) => owner === 'A' ? held : undefined;   // A의 최신 조회만 붙잡는다
  fixture.settings.additionalNotices = [];
  try {
    await page.reload();
    await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
    await switchAccount(page, 'B');
    await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  } finally {
    release();
  }
  await page.waitForTimeout(500);
  await expect(page.locator('notice-rows-screen').getByText('A 계정 때 받은 새 공지')).toHaveCount(0);
});
