import { test, expect, type CDPSession, type Page } from '@playwright/test';

// 안드로이드 휴대폰에서 목록·설정 끝을 더 당기면 본문만 살짝 따라 올라왔다가 돌아온다.
test.use({ hasTouch: true });

async function open(page: Page, path = '/?api=sample/api/v1') {
  await page.goto(path);
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as any;
    const base = app.notices.find((n: any) => app.kindOf(n) === 'all');
    app.notices = [...app.notices, ...Array.from({ length: 40 }, (_, i) => ({ ...base, id: `${base.source_id}/bounce-${i}`, article_no: `bounce-${i}`, title: `끝 튕김 시험 공지 ${i}`, deadline: null, dup_key: null, dup_text_key: null }))];
  });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeGreaterThan(500);
}
async function toBottom(page: Page) {
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(250);
}
const touch = (cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd', points: [number, number][] = []) =>
  cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
/** 손가락을 댄 채로 끌어 둔다. */
async function drag(page: Page, dx = 0, dy = -200) {
  const from = Math.min(500, page.viewportSize()!.height - 110);
  const cdp = await page.context().newCDPSession(page);
  await touch(cdp, 'touchStart', [[200, from]]);
  for (let step = 1; step <= 8; step++) await touch(cdp, 'touchMove', [[200 + (dx * step) / 8, from + (dy * step) / 8]]);
  await page.waitForTimeout(100);
  return cdp;
}
/** 지금 올라와 있는 거리(px)와 transform이 남은 요소 수. */
const lifted = (page: Page) => page.evaluate(() => {
  const moved = [...document.querySelectorAll<HTMLElement>('main.list-pane *')].filter((element) => element.style.transform);
  return { count: moved.length, y: moved.length ? -new DOMMatrixReadOnly(moved[0].style.transform).m42 : 0 };
});
const fixedPlaces = (page: Page) => page.evaluate(() => ['.navigation-head header', 'nav.tabbar'].map((selector) => document.querySelector(selector)!.getBoundingClientRect().top));
const edge = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorY);

test.describe('phone', () => {
  test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== 'mobile', 'phone only'));

  test('pulling past the end lifts only the content and returns it completely', async ({ page }) => {
    await open(page);
    expect(await edge(page)).not.toBe('none');
    await toBottom(page);
    await expect.poll(() => edge(page)).toBe('none');
    const places = await fixedPlaces(page);
    const y = await page.evaluate(() => scrollY);
    const cdp = await drag(page);
    const up = await lifted(page);
    expect(up.count).toBeGreaterThan(0);
    expect(up.y).toBeGreaterThan(20);
    expect(up.y).toBeLessThan(60);
    expect(await fixedPlaces(page)).toEqual(places);
    await touch(cdp, 'touchEnd');
    await expect.poll(() => lifted(page)).toEqual({ count: 0, y: 0 });
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    expect(await page.evaluate(() => scrollY)).toBe(y);
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(() => edge(page)).not.toBe('none');
  });

  test('the settings screen bounces too', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 420 });
    await open(page);
    await page.getByRole('button', { name: '설정', exact: true }).click();
    await expect(page.locator('platform-settings-screen button').first()).toBeVisible();
    await toBottom(page);
    const cdp = await drag(page, 0, -150);
    expect((await lifted(page)).y).toBeGreaterThan(20);
    await touch(cdp, 'touchEnd');
    await expect.poll(() => lifted(page)).toEqual({ count: 0, y: 0 });
  });

  test('nothing moves in the middle, sideways, with two fingers, or behind a dialog', async ({ page }) => {
    await open(page);
    await page.evaluate(() => scrollTo(0, 200));
    await page.waitForTimeout(250);
    let cdp = await drag(page);
    expect((await lifted(page)).count).toBe(0);
    await touch(cdp, 'touchEnd');
    await toBottom(page);
    cdp = await drag(page, -200, -30);
    expect((await lifted(page)).count).toBe(0);
    await touch(cdp, 'touchEnd');
    await toBottom(page);
    cdp = await drag(page);
    await touch(cdp, 'touchStart', [[200, 300], [250, 300]]);
    await expect.poll(async () => (await lifted(page)).count).toBe(0);
    await touch(cdp, 'touchEnd');
    await page.evaluate(() => { const dialog = document.createElement('dialog'); document.body.append(dialog); dialog.show(); });
    await toBottom(page);
    cdp = await drag(page);
    expect((await lifted(page)).count).toBe(0);
    await touch(cdp, 'touchEnd');
  });

  test('reduced motion turns it off', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    await toBottom(page);
    const cdp = await drag(page);
    expect((await lifted(page)).count).toBe(0);
    expect(await edge(page)).not.toBe('none');
    await touch(cdp, 'touchEnd');
  });

  test.describe('iOS', () => {
    test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
    test('keeps the system bounce', async ({ page }) => {
      await open(page);
      await toBottom(page);
      const cdp = await drag(page);
      expect((await lifted(page)).count).toBe(0);
      expect(await edge(page)).not.toBe('none');
      await touch(cdp, 'touchEnd');
    });
  });
});

test('a wide screen never bounces', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop only');
  await page.goto('/?api=sample/api/v1');
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  await page.locator('main.list-pane').evaluate((main) => main.scrollTo(0, main.scrollHeight));
  const cdp = await drag(page);
  expect((await lifted(page)).count).toBe(0);
  await touch(cdp, 'touchEnd');
});
