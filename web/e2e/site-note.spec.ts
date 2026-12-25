import { expect, test, type Page } from '@playwright/test';
import { deepLink, fastEntryFixture, sharedTitle } from './fixtures/fast-entry.mjs';

const note = (page: Page) => page.locator('.site-note');
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
const bigTargets = async (page: Page) => {
  for (const link of await note(page).getByRole('link').all()) {
    const box = (await link.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
};
const names = (page: Page) => note(page).getByRole('link').allInnerTexts();
const widths = [{ width: 360, height: 740 }, { width: 412, height: 892 }, { width: 1440, height: 900 }];

for (const scheme of ['light', 'dark'] as const) {
  test(`login and shared screens say it is not an official service (${scheme})`, async ({ page }, info) => {
    test.skip(info.project.name !== 'mobile', 'sets its own widths');
    await page.emulateMedia({ colorScheme: scheme });
    await fastEntryFixture(page, { user: null });
    for (const size of widths) {
      await page.setViewportSize(size);
      await page.goto('/');
      await expect(note(page)).toContainText('성균관대 공식 서비스가 아닙니다');
      expect(await names(page)).toEqual(['문의·신고', '오픈소스']);
      // 약관과 처리방침은 동의 문장에 한 번만 있다.
      await expect(page.getByRole('link', { name: '이용약관' })).toHaveCount(1);
      const button = (await page.getByRole('button', { name: 'Google로 계속하기' }).boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual((await note(page).boundingBox())!.y);
      await noOverflow(page);
      await bigTargets(page);
      if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/login-${size.width}-${scheme}.png`, fullPage: true });

      await page.goto(deepLink());
      await expect(page.getByRole('heading', { name: sharedTitle })).toBeVisible();
      expect(await names(page)).toEqual(['이용약관', '개인정보 처리방침', '문의·신고']);
      await noOverflow(page);
      await bigTargets(page);
      if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/shared-${size.width}-${scheme}.png` });
      // 아래 로그인 시트가 열려 있어도 끝까지 내리면 안내가 시트 위에 보인다.
      await note(page).evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const sheet = page.locator('.login-sheet');
      if (await sheet.count()) {
        const box = (await note(page).boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual((await sheet.boundingBox())!.y);
        if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/shared-end-${size.width}-${scheme}.png` });
      }
    }
  });
}

test('a signed-out visitor reaches the privacy page from 문의', async ({ page }) => {
  await fastEntryFixture(page, { user: null });
  await page.goto('/');
  await note(page).getByRole('link', { name: '문의·신고', exact: true }).click();
  await expect(page).toHaveURL(/privacy\.html#s9$/);
  await expect(page.locator('a[href^="mailto:"]').first()).toBeAttached();
});

test('the notice list ends with the note once, the tab bar has none; settings end with it', async ({ page }) => {
  await fastEntryFixture(page, { user: 'A' });
  await page.goto('/');
  await expect(page.locator('notice-rows-screen')).toBeAttached();
  // 로그인한 사람의 문의·신고는 처리방침이 아니라 앱의 문의하기로 가는 단추다.
  await expect(note(page)).toHaveCount(1);
  await expect(note(page).getByRole('button', { name: '문의·신고' })).toHaveCount(1);
  await expect(page.locator('nav.tabbar .site-note')).toHaveCount(0);
  await page.goto('/?view=settings');
  await expect(note(page)).toHaveText('성균관대 공식 서비스가 아닙니다');
  await expect(note(page).getByRole('link')).toHaveCount(0);
  await note(page).scrollIntoViewIfNeeded();
  await noOverflow(page);
  if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/settings-${page.viewportSize()!.width}.png` });
});
