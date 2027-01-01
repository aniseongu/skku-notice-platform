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
      expect(await names(page)).toEqual(['개인정보 처리방침', '문의·신고', '오픈소스']);
      // 약관은 동의 문장에, 처리방침은 맨 아래에 한 번씩만 있다. 처리방침은 더 굵다.
      await expect(page.getByRole('link', { name: '이용약관' })).toHaveCount(1);
      await expect(page.getByRole('link', { name: '개인정보 처리방침' })).toHaveCount(1);
      await expect(note(page).getByRole('link', { name: '개인정보 처리방침' })).toHaveCSS('font-weight', '700');
      const button = (await page.getByRole('button', { name: 'Google로 계속하기' }).boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual((await note(page).boundingBox())!.y);
      await noOverflow(page);
      await bigTargets(page);
      if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/login-${size.width}-${scheme}.png`, fullPage: true });

      await page.goto(deepLink());
      await expect(page.getByRole('heading', { name: sharedTitle })).toBeVisible();
      expect(await names(page)).toEqual(['이용약관', '개인정보 처리방침', '문의·신고']);
      // 처리방침만 굵거나 진하지 않다.
      expect(new Set(await note(page).locator('a').evaluateAll((els) => els.map((el) => `${getComputedStyle(el).fontWeight} ${getComputedStyle(el).color}`))).size).toBe(1);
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
  // 휴대폰은 목록 끝에, PC는 왼쪽 사이드바 아래에 한 번만 있다.
  const phone = page.viewportSize()!.width < 720;
  await expect(note(page)).toHaveCount(1);
  await expect(page.locator(phone ? '.list-pane .site-note' : '.sidebar .site-note')).toHaveCount(1);
  await expect(note(page).getByRole('button', { name: '문의·신고' })).toHaveCount(1);
  await expect(page.locator('nav.tabbar .site-note')).toHaveCount(0);
  await page.goto('/?view=settings');
  const shown = page.locator('.site-note:visible');
  await expect(shown).toHaveCount(1);
  if (phone) {
    await expect(shown).toHaveText('성균관대 공식 서비스가 아닙니다');
    await expect(shown.getByRole('link')).toHaveCount(0);
  } else await expect(page.locator('.sidebar .site-note')).toBeVisible();
  await shown.scrollIntoViewIfNeeded();
  await noOverflow(page);
  if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/settings-${page.viewportSize()!.width}.png` });
});

test('휴대폰은 공지가 적어도 안내가 첫 화면에 없고 끝까지 내리면 탭 막대 위에 보인다', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', '휴대폰 배치');
  await fastEntryFixture(page, { user: 'A' });
  for (const size of widths.slice(0, 2)) {
    await page.setViewportSize(size);
    await page.goto('/');
    await expect(note(page)).toBeAttached();
    await page.evaluate(() => window.scrollTo(0, 0));
    const barTop = async () => (await page.locator('nav.tabbar').boundingBox())!.y;
    expect((await note(page).boundingBox())!.y).toBeGreaterThanOrEqual(await barTop());
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const box = (await note(page).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(await barTop());
    await noOverflow(page);
  }
});

test('PC와 서랍은 사이드바 맨 아래에 두고 창이 낮아도 닿는다', async ({ page }, info) => {
  test.skip(info.project.name === 'mobile', 'PC 배치');
  await fastEntryFixture(page, { user: 'A' });
  for (const size of [{ width: 1440, height: 900 }, { width: 1440, height: 480 }, { width: 900, height: 700 }]) {
    await page.setViewportSize(size);
    await page.goto('/');
    await expect(page.locator('.sidebar .site-note')).toBeAttached();
    await expect(page.locator('.list-pane .site-note')).toHaveCount(0);
    if (size.width < 1080) await page.getByRole('button', { name: '메뉴 열기' }).click();
    const foot = page.locator('.sidebar .side-foot'), side = page.locator('.sidebar .site-note');
    await side.scrollIntoViewIfNeeded();
    const a = (await foot.boundingBox())!, b = (await side.boundingBox())!;
    expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
    expect(b.y + b.height).toBeLessThanOrEqual(size.height);
  }
});
