import { test, expect, type Page } from '@playwright/test';

// 성대 공지·인턴 공고는 30건씩 "더 보기", 인턴 공고는 판정이 있으면 '나와 맞는 공고'부터 보인다.
test.use({ hasTouch: async ({ viewport }, use) => { await use(!!viewport && viewport.width < 720); } });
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
  await expect(more(page)).toHaveText('더 보기40건 남음');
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
  await expect(page.locator('.select-all')).toContainText('전체 70건 선택');
  await page.locator('.select-all input').check();
  await expect(page.locator('.select-all')).toContainText('70건 선택됨');
  await more(page).click();
  await expect(rows(page)).toHaveCount(60);
  await expect(page.locator('.selection-check input:checked')).toHaveCount(60);
});

test('the keyboard walks past the 30th row into the next ones', async ({ page }) => {
  test.skip(phone(page), '키보드 이동은 PC');
  await open(page);
  for (let i = 0; i < 32; i++) await page.keyboard.press('j');
  await expect(rows(page)).toHaveCount(60);
  await expect(rows(page).nth(31)).toHaveAttribute('aria-current', 'true');
  await expect(rows(page).nth(31)).toBeInViewport();
});

/** 강조된 줄과 초점이 있는 줄이 같은 한 줄인지, Enter가 그 줄의 원문을 여는지 본다. */
async function onlyRow(page: Page, index: number) {
  await expect(rows(page).nth(index)).toHaveAttribute('aria-current', 'true');
  await expect(rows(page).nth(index)).toBeFocused();
  await expect(page.locator('a.row[aria-current="true"]')).toHaveCount(1);
}
const openedByEnter = async (page: Page) => {
  await page.evaluate(() => { (window as any).opened = []; window.open = ((url: string) => { (window as any).opened.push(url); return null; }) as typeof window.open; });
  await page.keyboard.press('Enter');
  return page.evaluate(() => (window as any).opened as string[]);
};

test('after more, the first j picks the focused row and focus follows j and k', async ({ page }) => {
  test.skip(phone(page), '키보드 이동은 PC');
  await open(page);
  await more(page).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page).nth(30)).toBeFocused();
  await page.keyboard.press('j');
  await onlyRow(page, 30);
  await page.keyboard.press('j');
  await onlyRow(page, 31);
  await page.keyboard.press('k');
  await onlyRow(page, 30);
  await page.keyboard.press('j');
  expect(await openedByEnter(page)).toEqual([await rows(page).nth(31).getAttribute('href')]);
});

test('a row focused by Tab is picked by j or k before moving on', async ({ page }) => {
  test.skip(phone(page), '키보드 이동은 PC');
  await open(page);
  await rows(page).nth(3).click();
  await rows(page).nth(3).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(rows(page).nth(5)).toBeFocused();
  await page.keyboard.press('k');
  await onlyRow(page, 5);
  await page.keyboard.press('k');
  await onlyRow(page, 4);
  expect(await openedByEnter(page)).toEqual([await rows(page).nth(4).getAttribute('href')]);
});

test('a toast never covers the more button at the end of the list', async ({ page }) => {
  test.skip(!phone(page), '휴대폰 폭');
  for (const width of [360, 412]) {
    await page.setViewportSize({ width, height: 780 });
    await open(page);
    await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.listChanged(); app.requestUpdate(); });
    await expect(rows(page)).toHaveCount(30);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const place = () => more(page).evaluate((el) => el.getBoundingClientRect().top);
    const before = await place();
    await page.evaluate(() => (document.querySelector('notice-app') as any).showToast('새 공지 12건은 AI가 확인하고 있어요. 확인이 끝나면 보여 드려요', null, '', 60000));
    const toast = (await page.locator('.toast').boundingBox())!;
    const button = (await more(page).boundingBox())!;
    expect(button.y + button.height).toBeLessThanOrEqual(toast.y);
    expect(await place()).toBe(before);
    await more(page).click();
    await expect(rows(page)).toHaveCount(60);
  }
});

test('more by keyboard keeps the new row between the bars', async ({ page }) => {
  test.skip(!phone(page), '휴대폰 폭');
  await open(page);
  await more(page).evaluate((el: HTMLElement) => {
    window.scrollBy(0, el.getBoundingClientRect().bottom - document.querySelector('nav.tabbar')!.getBoundingClientRect().top);
    el.focus({ preventScroll: true });
  });
  const scrolled = await page.evaluate(() => scrollY);
  const bars = () => page.evaluate(() => document.documentElement.dataset.bars);
  await expect.poll(bars).toBe('float'); // 스크롤 알림이 반영된 뒤에 잰다
  const barsBefore = await bars();
  await page.keyboard.press('Enter');
  const row = rows(page).nth(30);
  await expect(row).toBeFocused();
  const box = (await row.boundingBox())!;
  const bar = (await page.locator('nav.tabbar').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
  expect(box.y + box.height).toBeGreaterThan(bar.y - 2);   // 가려진 만큼만
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(scrolled);
  expect(await row.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
  expect(await bars()).toBe(barsBefore);
});

/** 손가락(휴대폰)이나 마우스로 화면의 한 점을 누른다. */
const press = (page: Page, x: number, y: number) => phone(page) ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
const widths = (page: Page) => phone(page) ? [360, 412] : [1440];
/** 목록에서 고른(열린) 줄. PC는 처음부터 첫 공지가 열려 있고, 휴대폰은 없다. */
const opened = (page: Page) => page.evaluate(() => ({ current: [...document.querySelectorAll('a.row[aria-current="true"]')].map((row) => row.getAttribute('data-id')), reading: !!document.querySelector('.reading') }));
const scrolledTo = (page: Page) => page.evaluate(() => innerWidth < 720 ? scrollY : document.querySelector('.list-pane')!.scrollTop);

test('pressing more by touch or mouse moves nothing and shows no focus or selection', async ({ page }) => {
  for (const width of widths(page)) {
    await page.setViewportSize({ width, height: 800 });
    await open(page);
    await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.listChanged(); app.requestUpdate(); });
    await expect(rows(page)).toHaveCount(30);
    await more(page).scrollIntoViewIfNeeded();
    const untouched = await opened(page);
    const measure = async () => ({ scroll: await scrolledTo(page), row: (await rows(page).nth(29).boundingBox())!.y });
    const before = await measure();
    const button = (await more(page).boundingBox())!;
    // 막대 상태는 스크롤 이벤트(다음 프레임)에 바뀌므로, 앞의 스크롤이 반영된 뒤에 읽는다.
    const bars = await page.evaluate(() => new Promise<string | undefined>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(document.documentElement.dataset.bars)))));
    await press(page, button.x + button.width / 2, button.y + button.height / 2);
    await expect(rows(page)).toHaveCount(60);
    expect(await measure()).toEqual(before);
    // 새 첫 줄은(새 날짜 묶음이면 그 머리부터) 단추가 있던 자리에서 시작한다.
    const start = await rows(page).nth(30).evaluate((row) => {
      const item = row.closest('li')!;
      return item.previousElementSibling ? row.getBoundingClientRect().top : row.closest('section')!.getBoundingClientRect().top - parseFloat(getComputedStyle(row.closest('section')!).marginTop);
    });
    expect(Math.abs(start - button.y)).toBeLessThanOrEqual(1);
    const row = rows(page).nth(30);
    await expect(row).toBeFocused();
    expect(await row.evaluate((el) => el.matches(':focus-visible'))).toBe(false);
    await expect(row).toHaveAttribute('aria-current', 'false');
    await page.mouse.move(0, 0);
    const paint = (i: number) => rows(page).nth(i).evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).outlineStyle]);
    expect(await paint(30)).toEqual(await paint(31));
    expect(await row.evaluate((el) => [el.getAnimations().length, el.closest('section')!.getAnimations({ subtree: true }).length])).toEqual([0, 0]);
    expect(await page.evaluate(() => document.documentElement.dataset.bars)).toBe(bars);
    expect(await opened(page)).toEqual(untouched);
  }
});

test('a second quick press on the same spot does not open the notice that arrived there', async ({ page }) => {
  await open(page);
  await more(page).scrollIntoViewIfNeeded();
  const button = (await more(page).boundingBox())!;
  const x = button.x + button.width / 2, y = button.y + button.height / 2;
  const untouched = await opened(page);
  await press(page, x, y);
  await press(page, x, y);
  await expect(rows(page)).toHaveCount(60);
  expect(await opened(page)).toEqual(untouched);
  // 잠깐 뒤 같은 자리를 다시 누르면 평소처럼 열린다.
  await page.waitForTimeout(550);
  await press(page, x, y);
  await expect.poll(async () => { const now = await opened(page); return now.reading || now.current.join() !== untouched.current.join(); }).toBe(true);
});

test('a quick press on another row right after more still opens it', async ({ page }) => {
  await open(page);
  await more(page).scrollIntoViewIfNeeded();
  const above = (await rows(page).nth(28).boundingBox())!;
  const id = await rows(page).nth(28).getAttribute('data-id');
  await more(page).click();
  await press(page, above.x + above.width / 2, above.y + above.height / 2);
  await expect.poll(async () => { const now = await opened(page); return phone(page) ? now.reading : now.current.includes(id); }).toBe(true);
});

test('opening the last rows while at the bottom does not pull the scroll back', async ({ page }) => {
  await open(page, 31);
  await page.evaluate(() => { const el = innerWidth < 720 ? document.scrollingElement! : document.querySelector('.list-pane')!; el.scrollTop = el.scrollHeight; });
  const before = await scrolledTo(page);
  await more(page).click();
  await expect(rows(page)).toHaveCount(31);
  expect(await scrolledTo(page)).toBe(before);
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
const rest = (page: Page) => page.locator('.intern-rest');

test('without any AI verdict there is no hidden-count line and every notice shows', async ({ page }) => {
  await open(page, 3, 40, '&tab=intern');
  await expect(more(page)).toContainText('10건 남음');
  await more(page).click();
  await expect(rows(page)).toHaveCount(40);
  await expect(scope(page)).toHaveCount(0);
  await expect(rest(page)).toHaveCount(0);
});

test('the end of the list says how many are hidden and leads to everything from the top', async ({ page }) => {
  await open(page, 3, 80, '&tab=intern');
  await judge(page, (i) => i % 2 ? 'not_relevant' : 'relevant');
  await expect(rest(page)).toHaveCount(0);   // 더 보기가 남아 있으면 끝 줄은 없다
  await more(page).click();
  await expect(rows(page)).toHaveCount(40);
  await expect(rest(page)).toContainText('AI가 안 맞는다고 본 40건을 숨겼어요');
  const button = rest(page).getByRole('button', { name: '전체 보기' });
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  const untouched = await opened(page);
  await press(page, box.x + box.width / 2, box.y + box.height / 2);
  await press(page, box.x + box.width / 2, box.y + box.height / 2);
  await expect(rows(page)).toHaveCount(30);
  // 상세를 닫고 처음부터 보이며, 두 번째 누름으로 어떤 공고도 열리지 않는다.
  expect(untouched.reading).toBe(false);
  expect(await opened(page)).toEqual({ current: [], reading: false });
  await expect(rest(page)).toHaveCount(0);
  await expect(scope(page)).toContainText('40건도 보여요');
  await expect.poll(() => page.evaluate(() => innerWidth < 720 ? scrollY : document.querySelector('.list-pane')!.scrollTop)).toBe(0);
});

test('interns start with the ones that fit, one click shows everything, and the choice is remembered', async ({ page }) => {
  await open(page, 3, 80, '&tab=intern');
  await expect(scope(page)).toHaveCount(0);   // 판정이 없으면 전체
  await expect(more(page)).toContainText('50건 남음');
  // 40개는 해당 없음, 나머지는 해당·확인 필요·판정 없음.
  await judge(page, (i) => i % 2 ? 'not_relevant' : i % 8 === 0 ? 'maybe' : i % 8 === 2 ? null : 'relevant');
  await expect(scope(page)).toContainText('AI가 안 맞는다고 본 40건을 숨겼어요');
  await expect(more(page)).toContainText('10건 남음');
  await search(page).fill('2번');   // 2번은 해당 없음: 검색은 전체에서 찾는다
  await expect(rows(page).filter({ hasText: /채용 2번/ })).toHaveCount(1);
  await search(page).fill('');
  const button = scope(page).getByRole('button');
  const box = await button.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await button.click();
  await expect(scope(page)).toContainText('AI가 안 맞는다고 본 40건도 보여요');
  await expect(more(page)).toContainText('50건 남음');
  const after = await button.boundingBox();
  expect([after!.x, after!.y]).toEqual([box!.x, box!.y]);   // 설명 옆 같은 자리
  await page.reload();
  await expect(rows(page).first()).toBeVisible();
  await judge(page, (i) => i % 2 ? 'not_relevant' : 'relevant');
  await expect(scope(page)).toContainText('40건도 보여요');
  await scope(page).getByRole('button', { name: '숨기기' }).click();
  await expect(scope(page)).toContainText('40건을 숨겼어요');
});

test('when nothing fits, the empty list leads to everything', async ({ page }) => {
  await open(page, 3, 40, '&tab=intern');
  await judge(page, () => 'not_relevant');
  await expect(page.getByText('안 맞는 공고만 있어요')).toBeVisible();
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
  // 세 자리 수도 단추와 한 줄에 다 보인다(말줄임·줄바꿈 없음). 인턴 탭은 '공고 찾기'다.
  await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.internOtherCount = () => 128; app.requestUpdate(); });
  await expect(scope(page)).toContainText('128건을 숨겼어요');
  const fits = () => scope(page).evaluate((el) => { const p = el.querySelector('p')!, b = el.querySelector('button')!; return [p.getBoundingClientRect().height <= 18, p.scrollWidth <= p.clientWidth, b.getBoundingClientRect().right <= innerWidth, el.getBoundingClientRect().height]; });
  expect(await fits()).toEqual([true, true, true, 44]);
  await expect(page.locator('input[type="search"]:visible')).toHaveAttribute('placeholder', '공고 찾기');
  await expect(page.getByRole('searchbox', { name: '공고 찾기' })).toBeVisible();
  // 칩은 36px로 보이고 눌리는 높이는 44px이다.
  const hit = await page.locator('.chip-add').evaluate((el) => { const box = el.getBoundingClientRect(), x = box.left + box.width / 2; return [box.height, el.contains(document.elementFromPoint(x, box.top - 3.5)), el.contains(document.elementFromPoint(x, box.bottom + 3.5))]; });
  expect(hit).toEqual([36, true, true]);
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

const note = (page: Page) => page.locator('.site-note');

test('every list tab ends with the site note, once, with three 44px links', async ({ page }) => {
  await open(page);
  for (const tab of ['all', 'intern', 'coop', 'club', 'saved']) {
    await page.evaluate((name) => (document.querySelector('notice-app') as any).openTab(name), tab);
    await expect(note(page)).toHaveCount(1);
    await expect(note(page)).toContainText('성균관대 공식 서비스가 아닙니다');
    await expect(note(page).locator('a')).toHaveText(['이용약관', '개인정보 처리방침', '문의·신고']);
    for (const link of await note(page).locator('a').all()) expect((await link.boundingBox())!.height).toBe(44);
    const list = (await page.locator('main.list-pane .list').boundingBox())!;
    const box = (await note(page).boundingBox())!, pane = (await page.locator('main.list-pane').boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(list.y + list.height - 1);
    expect(box.x).toBeGreaterThanOrEqual(pane.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  }
});

test('the note stays below more, well apart, and a trip to the terms or a question comes back to the same spot', async ({ page }) => {
  await open(page);
  await more(page).scrollIntoViewIfNeeded();
  await expect(note(page)).toHaveCount(1);
  const button = (await more(page).boundingBox())!, link = (await note(page).locator('a').first().boundingBox())!;
  expect(link.y - (button.y + button.height)).toBeGreaterThanOrEqual(24);
  await more(page).click();
  await expect(rows(page)).toHaveCount(60);
  await expect(note(page)).toHaveCount(1);
  await note(page).scrollIntoViewIfNeeded();
  const before = await scrolledTo(page);
  expect(before).toBeGreaterThan(500);
  await note(page).getByRole('link', { name: '이용약관' }).click();
  await expect(page).toHaveURL(/terms\.html/);
  await page.goBack();
  await expect(rows(page)).toHaveCount(60);
  await expect.poll(() => scrolledTo(page)).toBe(before);
  // 로그인한 사람의 "문의"는 앱의 문의하기로 바로 간다.
  await page.evaluate(() => { const app = document.querySelector('notice-app') as any; Object.assign(app, { profileStatus: 'unavailable', authUserId: 'e2e-user', onboardingDismissed: true, accountDataLoaded: true, aiStateLoaded: true, subscriptions: app.sources.map((s: { id: string }) => s.id), subscriptionsLoading: false, listCachePending: false }); app.requestUpdate(); });
  await expect(rows(page)).toHaveCount(60);
  await note(page).scrollIntoViewIfNeeded();
  const signedIn = await scrolledTo(page);
  await note(page).getByRole('button', { name: '문의·신고' }).click();
  await expect(page).toHaveURL(/section=feedback/);
  await page.goBack();
  await expect(rows(page)).toHaveCount(60);
  await expect.poll(() => scrolledTo(page)).toBe(signedIn);
});

test('with no highlighted row, Enter opens nothing and the first j or k picks the first row', async ({ page }) => {
  test.skip(phone(page), '키보드 이동은 PC');
  await open(page);
  for (const key of ['j', 'k']) {
    // 목록 조건을 바꾸면 상세 칸이 닫혀 강조된 줄이 없다(새로 연 화면도 같은 상태가 된다).
    await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.listChanged(); app.requestUpdate(); (document.activeElement as HTMLElement)?.blur(); });
    await expect(page.locator('a.row[aria-current="true"]')).toHaveCount(0);
    expect(await openedByEnter(page)).toEqual([]);
    await page.keyboard.press(key);
    await onlyRow(page, 0);
  }
  expect(await openedByEnter(page)).toEqual([await rows(page).first().getAttribute('href')]);
});

test('at the very end a toast leaves the note links free', async ({ page }) => {
  for (const width of widths(page)) {
    await page.setViewportSize({ width, height: 780 });
    await open(page);
    await page.evaluate(() => (document.querySelector('notice-app') as any).showToast('새 공지 12건은 AI가 확인하고 있어요. 확인이 끝나면 보여 드려요', null, '', 60000));
    await page.evaluate(() => { const el = innerWidth < 720 ? document.scrollingElement! : document.querySelector('.list-pane')!; el.scrollTop = el.scrollHeight; });
    const toast = (await page.locator('.toast').boundingBox())!;
    for (const link of await note(page).locator('a').all()) {
      const box = (await link.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(toast.y);
    }
    expect(await page.locator('.toast').evaluate((el) => getComputedStyle(el).textWrapStyle)).toBe('balance');
  }
});

test('with nothing saved the sifting tools are gone, and other tabs keep them', async ({ page }) => {
  await open(page);
  const tools = () => Promise.all([search(page).count(), page.locator('.view-options').count(), page.locator('.chip-add:visible').count(), page.locator('.board-picker:visible').count()]);
  await tabButton(page, '저장').click();
  await expect(page.getByText('저장한 공지가 없어요')).toBeVisible();
  await expect.poll(tools).toEqual([0, 0, 0, 0]);
  await tabButton(page, '성대 공지').click();
  await expect(search(page)).toHaveCount(1);
  await expect(page.locator('.view-options')).toHaveCount(1);
  // 저장이 있으면 거르기 결과가 0이어도 도구는 남는다.
  await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.toggleSave(app.notices[0]); });
  await tabButton(page, '저장').click();
  await expect(search(page)).toHaveCount(1);
  await search(page).fill('없는 말');
  await expect(rows(page)).toHaveCount(0);
  await expect(search(page)).toHaveCount(1);
  await expect(page.locator('.view-options')).toHaveCount(1);
});
