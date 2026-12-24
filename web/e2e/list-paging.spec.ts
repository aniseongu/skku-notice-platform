import { test, expect, type Page } from '@playwright/test';

// 성대 공지·인턴 공고는 30건씩 "더 보기", 인턴 공고는 판정이 있으면 '나와 맞는 공고'부터 보인다.
const day = (i: number) => new Date(Date.UTC(2026, 10, 30) - Math.floor(i / 20) * 864e5).toISOString().slice(0, 10);
const notice = (source: string, i: number) => ({ id: `${source}/${1000 - i}`, source_id: source, article_no: String(1000 - i), title: `${source === 'intern-site' ? '인턴 채용' : '장학 안내'} ${i + 1}번`, category: null, url: `https://www.skku.edu/x?n=${source}${i}`, posted_on: day(i), pinned: false, deadline: null, first_seen: null });
const feed = (school: number, intern: number) => ({ version: 1, generated_at: new Date().toISOString(),
  sources: [{ id: 'skku-notice01', name: '성균관대 공지', url: 'https://www.skku.edu' }, { id: 'intern-site', name: '링커리어', url: 'https://linkareer.com', external: true }],
  notices: [...Array.from({ length: school }, (_, i) => notice('skku-notice01', i)), ...Array.from({ length: intern }, (_, i) => notice('intern-site', i))] });
const rows = (page: Page) => page.locator('notice-rows-screen a.row');
const more = (page: Page) => page.locator('button.more-rows');
const phone = (page: Page) => page.viewportSize()!.width < 720;

async function open(page: Page, school = 70, intern = 0, query = '') {
  const body = feed(school, intern);
  await page.route('**/sample/api/v1/notices.json*', (route) => route.fulfill({ json: body }));
  await page.route('**/sample/api/v1/notices/**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto(`/?api=sample/api/v1${query}`);
  await expect(query.includes('notice=') ? page.locator('notice-detail-screen') : rows(page).first()).toBeVisible();
}
const search = (page: Page) => page.locator('input[type="search"]:visible');
const tabButton = (page: Page, name: string) => phone(page) ? page.locator('nav.tabbar button', { hasText: name }) : page.locator('.app .side-item', { hasText: name }).first();

test('30 rows, then more below without moving what was on screen', async ({ page }) => {
  await open(page);
  await expect(rows(page)).toHaveCount(30);
  await expect(more(page)).toHaveText('더 보기40개 남음');
  await more(page).scrollIntoViewIfNeeded();
  const top = () => rows(page).nth(29).evaluate((row) => row.getBoundingClientRect().top);
  const before = await top();
  await more(page).click();
  await expect(rows(page)).toHaveCount(60);
  await expect(rows(page).nth(30)).toBeFocused();
  expect(await top()).toBe(before);
  await more(page).click();
  await expect(rows(page)).toHaveCount(70);
  await expect(more(page)).toHaveCount(0);
  expect((await rows(page).allTextContents()).map((text) => Number(/(\d+)번/.exec(text)![1]))).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
});

test('search looks through the whole list, and a changed condition starts from 30 again', async ({ page }) => {
  await open(page);
  await more(page).click();
  await expect(rows(page)).toHaveCount(60);
  await search(page).fill('65번');
  await expect(rows(page)).toHaveCount(1);
  await search(page).fill('');
  await expect(rows(page)).toHaveCount(30);
  await more(page).click();
  await page.locator('.sort-trigger').click();
  await page.locator('.sort-option', { hasText: '마감순' }).click();
  await expect(rows(page)).toHaveCount(30);
  await more(page).click();
  await tabButton(page, '인턴').click();
  await tabButton(page, '성대 공지').click();
  await expect(rows(page)).toHaveCount(30);
});

test('coming back from a notice and reloading keep the opened rows and the position', async ({ page }) => {
  await open(page);
  await more(page).click();
  await expect(rows(page)).toHaveCount(60);
  await rows(page).nth(50).scrollIntoViewIfNeeded();
  const scroller = () => page.evaluate(() => innerWidth < 720 ? scrollY : document.querySelector('.list-pane')!.scrollTop);
  const before = await scroller();
  await rows(page).nth(50).click();
  if (phone(page)) {
    await expect(page.locator('.reading')).toBeVisible();
    await page.goBack();
  }
  await expect(rows(page)).toHaveCount(60);
  await expect.poll(scroller).toBe(before);
  await page.reload();
  await expect(rows(page)).toHaveCount(60);
  await expect.poll(scroller).toBeGreaterThan(1000);
});

test('select all says it covers the rows that are not drawn yet', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: '선택', exact: true }).click();
  await expect(page.locator('.select-all')).toContainText('전체 70개 선택');
  await page.locator('.select-all input').check();
  await expect(page.locator('.select-all')).toContainText('70개 선택됨');
  await more(page).click();
  await expect(rows(page)).toHaveCount(60);
  await expect(page.locator('.selection-check input:checked')).toHaveCount(60);
});

test('the keyboard walks past the 30th row into the next ones', async ({ page }) => {
  test.skip(phone(page), '키보드 이동은 PC');
  await open(page);
  for (let i = 0; i < 31; i++) await page.keyboard.press('j');
  await expect(rows(page)).toHaveCount(60);
  await expect(rows(page).nth(31)).toHaveAttribute('aria-current', 'true');
  await expect(rows(page).nth(31)).toBeInViewport();
});

test('a shared link to a notice below the first 30 opens it without drawing the whole list', async ({ page }) => {
  await open(page, 70, 0, `&notice=${encodeURIComponent('skku-notice01/950')}`);
  await expect(page.locator('notice-detail-screen')).toContainText('장학 안내 51번');
  if (!phone(page)) await expect(rows(page)).toHaveCount(30);
});

async function judge(page: Page, verdict: (i: number) => 'relevant' | 'maybe' | 'not_relevant' | null) {
  const verdicts = Array.from({ length: 80 }, (_, i) => verdict(i));
  await page.evaluate((list) => {
    const app = document.querySelector('notice-app') as any;
    app.matched = { version: 1, generated_at: '', items: Object.fromEntries(list.flatMap((value, i) => value ? [[`intern-site/${1000 - i}`, { ai: { verdict: value, reason: '' } }]] : [])) };
  }, verdicts);
}
const scope = (page: Page) => page.locator('.intern-scope');

test('interns start with the ones that fit, one click shows everything, and the choice is remembered', async ({ page }) => {
  await open(page, 3, 80, '&tab=intern');
  await expect(scope(page)).toHaveCount(0);   // 판정이 없으면 전체
  await expect(more(page)).toContainText('50건 남음');
  // 40개는 해당 없음, 나머지는 해당·확인 필요·판정 없음.
  await judge(page, (i) => i % 2 ? 'not_relevant' : i % 8 === 0 ? 'maybe' : i % 8 === 2 ? null : 'relevant');
  await expect(scope(page)).toContainText('나와 맞는 공고 · 40건 숨김');
  await expect(more(page)).toContainText('10건 남음');
  await search(page).fill('2번');   // 2번은 해당 없음: 검색은 전체에서 찾는다
  await expect(rows(page).filter({ hasText: /채용 2번/ })).toHaveCount(1);
  await search(page).fill('');
  const button = scope(page).getByRole('button');
  const box = await button.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await button.click();
  await expect(scope(page)).toContainText('전체 공고 · 안 맞는 40건 포함');
  await expect(more(page)).toContainText('50건 남음');
  const after = await button.boundingBox();
  expect(after!.x + after!.width).toBe(box!.x + box!.width);
  await page.reload();
  await expect(rows(page).first()).toBeVisible();
  await judge(page, (i) => i % 2 ? 'not_relevant' : 'relevant');
  await expect(scope(page)).toContainText('전체 공고');
  await scope(page).getByRole('button', { name: '맞는 공고만' }).click();
  await expect(scope(page)).toContainText('40건 숨김');
});

test('when nothing fits, the empty list leads to everything', async ({ page }) => {
  await open(page, 3, 40, '&tab=intern');
  await judge(page, () => 'not_relevant');
  await expect(page.getByText('나와 맞는 공고가 아직 없어요')).toBeVisible();
  await expect(scope(page)).toHaveCount(0);
  await page.getByRole('button', { name: '전체 보기' }).click();
  await expect(rows(page)).toHaveCount(30);
});

test('the intern tools stay on one line at 360px', async ({ page }) => {
  test.skip(!phone(page), '휴대폰 폭');
  await page.setViewportSize({ width: 360, height: 780 });
  await open(page, 3, 80, '&tab=intern');
  await judge(page, (i) => i % 2 ? 'not_relevant' : 'relevant');
  await expect(scope(page)).toBeVisible();
  const tops = await page.locator('.view-options button').evaluateAll((buttons) => new Set(buttons.map((b) => Math.round(b.getBoundingClientRect().top))).size);
  expect(tops).toBe(1);
  expect((await scope(page).boundingBox())!.height).toBe(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('saved notices are all drawn', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as any;
    app.saved = app.notices.slice(0, 40).map((n: any) => ({ ...n, saved_at: new Date().toISOString() }));
  });
  await tabButton(page, '저장').click();
  await expect(rows(page)).toHaveCount(40);
  await expect(more(page)).toHaveCount(0);
});
