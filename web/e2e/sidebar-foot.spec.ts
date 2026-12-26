import { expect, test } from '@playwright/test';
import { fastEntryFixture } from './fixtures/fast-entry.mjs';

for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 600 }, { width: 1440, height: 1400 }]) {
  test(`사이드바 안내는 내려야 보인다 ${size.width}x${size.height}`, async ({ page }, info) => {
    test.skip(info.project.name === 'mobile', 'PC 배치');
    await page.setViewportSize(size);
    await fastEntryFixture(page, { user: 'A' });
    await page.goto('/');
    const side = page.locator('.sidebar'), note = side.locator('.site-note');
    await expect(note).toBeAttached();
    if (size.width < 1080) await page.getByRole('button', { name: '메뉴 열기' }).click();
    await expect(side.getByRole('button', { name: '설정', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(note).not.toBeInViewport();
    await side.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(note).toBeInViewport({ ratio: 1 });
    // Tab으로 닿으면 스크롤되어 보인다.
    await side.evaluate((el) => el.scrollTo(0, 0));
    await side.getByRole('button', { name: '설정', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(note.getByRole('link', { name: '이용약관' })).toBeFocused();
    await expect(note.getByRole('link', { name: '이용약관' })).toBeInViewport({ ratio: 1 });
    expect(await side.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}
