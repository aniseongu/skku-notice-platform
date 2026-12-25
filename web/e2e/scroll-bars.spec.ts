import { test, expect, type Page } from '@playwright/test';

// 휴대폰에서 아래로 내리면 위·아래 막대가 물러나고, 조금만 올려도 돌아온다. PC는 그대로다.
const header = '.navigation-head header';
const tabbar = 'nav.tabbar';

async function open(page: Page) {
  await page.goto('/?api=sample/api/v1');
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as any;
    const base = app.notices.find((n: any) => app.kindOf(n) === 'all');
    app.notices = [...app.notices, ...Array.from({ length: 60 }, (_, i) => ({ ...base, id: `${base.source_id}/bars-${i}`, article_no: `bars-${i}`, title: `긴 목록 시험 공지 ${i}`, deadline: null, dup_key: null, dup_text_key: null }))];
  });
  // 긴 목록을 다 그려 놓고 시험한다("더 보기"를 여러 번 누른 상태).
  await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.controller.page = { tab: 'all', limit: 300, last: null, reveal: null }; app.controller.requestUpdate(); });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeGreaterThan(2000);
}
const bars = (page: Page) => page.evaluate(() => document.documentElement.dataset.bars);
const scrollTop = (page: Page) => page.evaluate(() => scrollY);
async function wheel(page: Page, dy: number) {
  const before = await scrollTop(page);
  await page.mouse.move(200, 400);
  await page.mouse.wheel(0, dy);
  await expect.poll(() => scrollTop(page)).not.toBe(before);
}
async function hide(page: Page) {
  await wheel(page, 600);
  await expect.poll(() => bars(page)).toBe('hidden');
}
/** 위 막대는 화면 밖으로 나가고 아래 탭 막대는 그 자리에 남는다. */
const docked = (page: Page) => page.evaluate((selector) => Math.abs(document.querySelector(selector)!.getBoundingClientRect().bottom - innerHeight) < 1, tabbar);
const gone = async (page: Page) => (await docked(page)) && page.evaluate((selector) => document.querySelector(selector)!.getBoundingClientRect().bottom <= 1, header);
const back = async (page: Page) => (await docked(page)) && page.evaluate((selector) => Math.abs(document.querySelector(selector)!.getBoundingClientRect().top) < 1, header);
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test.describe('phone', () => {
  test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== 'mobile', 'phone only'));

  test('the header leaves on scroll down and returns on a small scroll up without moving the list', async ({ page }) => {
    await open(page);
    expect(await back(page)).toBe(true);
    const rowTop = () => page.evaluate(() => document.querySelectorAll('notice-rows-screen a.row')[20].getBoundingClientRect().top + scrollY);
    const before = await rowTop();
    await page.evaluate(() => {
      (window as any).shift = 0;
      new PerformanceObserver((list) => { for (const e of list.getEntries() as any[]) (window as any).shift += e.value; }).observe({ type: 'layout-shift' });
    });
    await hide(page);
    await expect.poll(() => gone(page)).toBe(true);
    expect(await rowTop()).toBe(before);
    await wheel(page, -20);
    await expect.poll(() => bars(page)).toBe('float');
    await expect.poll(() => back(page)).toBe(true);
    expect(await rowTop()).toBe(before);
    expect(await page.evaluate(() => (window as any).shift)).toBeLessThan(0.001);
    expect(await noOverflow(page)).toBe(true);
    // 맨 위로 옮기면(상태 막대 누르기와 같은 프로그램 스크롤) 그대로 보인다.
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(() => bars(page)).toBe('top');
  });

  test('a programmatic scroll does not hide the bars, and the bottom stays steady', async ({ page }) => {
    await open(page);
    await page.evaluate(() => scrollTo(0, 900));
    await expect.poll(() => bars(page)).toBe('float');
    await wheel(page, 100_000);
    await expect.poll(() => bars(page)).toBe('hidden');
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(200);
    expect(await bars(page)).toBe('hidden');
  });

  test('coming back from a notice does not let the returning header cover the top row', async ({ page }) => {
    await open(page);
    await hide(page);
    // 막대가 물러난 화면 맨 윗줄을 연다.
    const id = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('notice-rows-screen a.row')].find((row) => row.getBoundingClientRect().top >= 0)!.dataset.id!);
    const row = page.locator(`notice-rows-screen a.row[data-id="${id}"]`);
    const top = () => row.evaluate((element) => element.getBoundingClientRect().top);
    const before = await top();
    expect(before).toBeLessThan(72);
    // locator.click()은 누르기 전에 줄을 옮길 수 있어 보이는 자리를 그대로 누른다.
    await page.mouse.click(200, before + 30);
    await expect(page.locator('.reading')).toBeVisible();
    await page.goBack();
    await expect(row).toBeVisible();
    await expect.poll(top).toBe(before);
    await expect.poll(() => bars(page)).toBe('hidden');
    await expect.poll(() => gone(page)).toBe(true);
    await wheel(page, -20);
    await expect.poll(() => back(page)).toBe(true);
  });

  test('tab change brings the bars back, and reading a notice returns to the screen as it was left', async ({ page }) => {
    await open(page);
    await hide(page);
    await wheel(page, -20);
    await page.locator(`${tabbar} button`, { hasText: '저장' }).click();
    await expect.poll(() => bars(page)).toBe('top');
    await page.locator(`${tabbar} button`, { hasText: '성대 공지' }).click();
    await open(page);
    await hide(page);
    const saved = await scrollTop(page);
    // 가운데 줄은 이미 화면 안이라 누를 때 목록이 움직이지 않는다.
    const target = await page.evaluate(() => [...document.querySelectorAll('notice-rows-screen a.row')].findIndex((row) => row.getBoundingClientRect().top > 300));
    await page.locator('notice-rows-screen a.row').nth(target).click();
    await expect(page.locator('.reading')).toBeVisible();
    await page.goBack();
    await expect(page.locator(tabbar)).toBeVisible();
    await expect.poll(async () => Math.abs((await scrollTop(page)) - saved)).toBeLessThan(3);
    // 떠날 때처럼 위 막대는 물러나 있어 맨 윗줄이 가려지지 않는다.
    await expect.poll(() => bars(page)).toBe('hidden');
  });

  test('selecting, searching and keyboard focus keep the bars', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: '선택', exact: true }).click();
    await wheel(page, 700);
    await expect.poll(() => bars(page)).toBe('float');
    await page.getByRole('button', { name: '선택 끝내기' }).click();

    await page.evaluate(() => scrollTo(0, 0));
    await page.locator('.tools input[type=search]').fill('시험');
    await wheel(page, 700);
    await expect.poll(() => bars(page)).toBe('float');
    await page.evaluate(() => scrollTo(0, 0));
    await page.locator('.tools input[type=search]').fill('');
    await page.locator('.tools input[type=search]').blur();

    await hide(page);
    // 숨은 막대에 키보드 초점이 오면 바로 보이고, 초점이 있는 동안은 숨지 않는다.
    await page.locator(`${header} button[aria-label="설정"]`).focus();
    await page.keyboard.press('Shift+Tab');
    await expect.poll(() => back(page)).toBe(true);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(400);
    expect(await back(page)).toBe(true);
  });

  test('focusing a row or a header button does not leave it under the bars or move the list by itself', async ({ page }) => {
    await open(page);
    await page.evaluate(() => scrollTo(0, 900));
    await expect.poll(() => bars(page)).toBe('float');
    const at = await scrollTop(page);
    await page.locator(`${header} button[aria-label="설정"]`).focus();
    expect(await scrollTop(page)).toBe(at);
    const row = page.locator('notice-rows-screen a.row').nth(2);
    await row.focus();
    const top = await row.evaluate((el) => el.getBoundingClientRect().top);
    expect(top).toBeGreaterThanOrEqual(await page.locator(header).evaluate((el) => el.getBoundingClientRect().bottom));
  });

  test('the current tab is one tap away and returns to the top', async ({ page }) => {
    await open(page);
    await hide(page);
    await page.locator(`${tabbar} [aria-current=page]`).click();
    await expect.poll(() => scrollTop(page)).toBe(0);
    await expect.poll(() => back(page)).toBe(true);
  });

  test('reduced motion switches without animation', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    expect(await page.locator(header).evaluate((el) => getComputedStyle(el).transitionProperty)).toBe('none');
    await hide(page);
    expect(await gone(page)).toBe(true);
  });
});

test('the narrow PC drawer stays visible while it closes and skips motion when reduced', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop only');
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto('/?api=sample/api/v1');
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  const state = () => page.locator('aside.sidebar').evaluate((el) => ({ visibility: getComputedStyle(el).visibility, right: el.getBoundingClientRect().right }));
  await page.getByRole('button', { name: '메뉴 열기' }).click();
  await expect.poll(async () => (await state()).right).toBe(280);
  await page.keyboard.press('Escape');
  expect((await state()).visibility).toBe('visible');
  await expect.poll(async () => (await state()).visibility).toBe('hidden');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '메뉴 열기' }).click();
  expect((await state()).right).toBe(280);
  await page.keyboard.press('Escape');
  expect((await state()).visibility).toBe('hidden');
});

test('wide screens keep the header and sidebar as they are', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop only');
  await page.goto('/?api=sample/api/v1');
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.bars = 'hidden'; });
  expect(await page.locator(header).evaluate((el) => getComputedStyle(el).translate)).toBe('none');
  await expect(page.locator(tabbar)).toBeHidden();
});
