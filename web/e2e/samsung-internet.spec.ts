import { test, expect, type Page } from '@playwright/test';

test.use({
  userAgent: 'Mozilla/5.0 (Linux; Android 16; SM-S948N) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/31.0 Chrome/138.0.0.0 Mobile Safari/537.36',
  viewport: { width: 384, height: 832 },
  hasTouch: true,
});

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Samsung Internet simulation runs only in the mobile project');
});

const boot = async (page: Page) => {
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
};

const showInstallBanner = async (page: Page) => {
  await page.evaluate(() => Object.assign(document.querySelector('notice-app') as object, {
    authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: true, pushStatus: 'on',
  }));
};

const settings = async (page: Page) => {
  await page.goto('/?view=settings&api=sample/api/v1');
  await page.locator('platform-settings-screen').waitFor();
  await page.waitForLoadState('networkidle');
  const banner = page.getByRole('region', { name: '앱 설치' });
  if (await banner.isVisible()) await banner.getByRole('button', { name: '확인', exact: true }).click();
  await page.locator('platform-settings-screen').getByRole('link', { name: /알림/ }).first().click();
};

test('loads without page errors or horizontal overflow', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await boot(page);
  expect(await page.evaluate(() => navigator.userAgent)).toContain('SamsungBrowser/31.0');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('shows Samsung menu guidance without an install prompt', async ({ page }) => {
  await boot(page);
  await showInstallBanner(page);
  const banner = page.getByRole('region', { name: '앱 설치' });
  await expect(banner).toContainText('메뉴(≡)');
  await expect(banner).toContainText('‘현재 페이지 추가’ → ‘홈 화면’');
  await expect(banner.getByRole('button', { name: '홈 화면에 추가' })).toHaveCount(0);
});

test('shows the install button when a prompt arrives before app load', async ({ page }) => {
  let resume: () => void = () => {};
  const blocked = new Promise<void>((resolve) => { resume = resolve; });
  await page.route('**/src/main.ts', async (route) => { await blocked; await route.continue(); });
  await page.goto('/?api=sample/api/v1', { waitUntil: 'commit' });
  await page.waitForFunction(() => '__skkuInstallPrompt' in window);
  await page.evaluate(() => {
    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(event, { prompt: async () => { (window as unknown as { installCalls: number }).installCalls++; } });
    (window as unknown as { installCalls: number }).installCalls = 0;
    window.dispatchEvent(event);
  });
  resume();
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await showInstallBanner(page);
  await page.getByRole('region', { name: '앱 설치' }).getByRole('button', { name: '홈 화면에 추가' }).click();
  expect(await page.evaluate(() => (window as unknown as { installCalls: number }).installCalls)).toBe(1);
});

test('all-new-notices switch is reachable by touch when available', async ({ page }) => {
  await settings(page);
  const toggle = page.locator('platform-settings-screen').getByRole('switch', { name: '관심 키워드가 없는 공지도 소리 내기' });
  test.skip(await toggle.count() === 0, 'The switch is hidden without Supabase account data in dev mode');
  await toggle.scrollIntoViewIfNeeded();
  await expect(toggle).toBeVisible();
  expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await toggle.tap();
});
