import { expect, test, type Page } from '@playwright/test';

// 동아리·학회 탭: 동아리·학회 모집 글. 성대 공지에는 섞이지 않고, 구독한 사람에게만 탭이 보인다.
type AppHandle = Record<string, unknown>;
const SOURCES = [
  { id: 'club-campus', name: '동아리·학회', url: 'https://skku-notice-platform.pages.dev/?club=campus', club: true },
  { id: 'club-federation', name: '외부 연합 동아리', url: 'https://skku-notice-platform.pages.dev/?club=federation', club: true },
];
const post = (n: number, source: string, title: string, category: string) => ({
  id: `${source}/${n}`, article_no: String(n), title, category, deadline: '2099-12-31T14:59:00+00:00', source_id: source,
  url: `https://blog.naver.com/club${n}/${n}`, posted_on: '2026-12-20', pinned: false, first_seen: '2026-12-20T09:00:00+09:00',
});
const NOTICES = [
  post(9101, 'club-campus', '[시험동아리] 중앙 신입부원 모집', '중앙동아리'),
  post(9102, 'club-campus', '[시험동아리] 단과대 신입부원 모집', '단과대 동아리'),
  post(9103, 'club-campus', '[시험학회] 학회 신입 모집', '학회'),
  post(9104, 'club-federation', '[시험연합] 연합 동아리 모집', '연합 동아리'),
];
const APPLY = 'https://forms.gle/club9103';

async function routeClub(page: Page) {
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES);
    data.notices.push(...NOTICES);
    await route.fulfill({ response: res, json: data });
  });
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: {
    version: 1, id: 'club', summary: null, body: '시험동아리가 신입부원을 모집해요', body_html: '<p>시험동아리가 신입부원을 모집해요</p>', attachments: [] } }));
}
const patchApp = (page: Page, patch: Record<string, unknown>) => page.evaluate((values) => {
  const app = document.querySelector('notice-app') as unknown as AppHandle;
  const w = window as unknown as { calls: unknown[][] };
  w.calls = [];
  for (const [key, value] of Object.entries(values)) {
    if (key === 'clubMeta') { app[key] = new Map(Object.entries(value as Record<string, unknown>)); continue; }   // Map은 evaluate로 넘길 수 없어 안에서 만든다
    app[key] = typeof value === 'string' && value.startsWith('fn:') ? (...args: unknown[]) => { w.calls.push([value.slice(3), ...args]); return Promise.resolve(true); } : value;
  }
}, patch);
const signedIn = (page: Page, subscriptions: string[]) => patchApp(page, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: true, subscriptions, subscriptionsLoading: false, subscriptionsError: '' });
const SCHOOL = ['skku-notice01', 'cse-notice'];

test('동아리·학회 글은 성대 공지에 섞이지 않는다', async ({ page }) => {
  await routeClub(page);
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await rows.first().waitFor();
  await signedIn(page, [...SCHOOL, 'club-campus', 'club-federation']);
  await expect(rows.first()).toBeVisible();
  await expect(rows.filter({ hasText: '[시험' })).toHaveCount(0);
  // 목록 개수와 읽지 않은 수·키워드 거르기 대상에도 들어가지 않는다.
  const ids = await page.evaluate(() => (document.querySelector('notice-app') as unknown as { visible(): { id: string }[] }).visible().map((n) => n.id));
  expect(ids.filter((id) => id.startsWith('club-'))).toEqual([]);
  const count = await page.evaluate(() => (document.querySelector('notice-app') as unknown as { tabCount(tab: string): number }).tabCount('all'));
  await patchApp(page, { subscriptions: SCHOOL });
  const without = await page.evaluate(() => (document.querySelector('notice-app') as unknown as { tabCount(tab: string): number }).tabCount('all'));
  expect(count).toBe(without);
});

test('구독하지 않았거나 로그인 전에는 동아리·학회 탭이 없다', async ({ page }) => {
  await routeClub(page);
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await expect(page.getByRole('button', { name: /^동아리·학회/ })).toHaveCount(0);
  await signedIn(page, SCHOOL);
  await expect(page.getByRole('button', { name: /^동아리·학회/ })).toHaveCount(0);
  await page.keyboard.press('5');
  await expect(page).not.toHaveURL(/tab=club/);
});

test('동아리·학회 탭: 분류 거르기, 지원하기, 연합 동아리 켜기', async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === 'mobile';
  await routeClub(page);
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await rows.first().waitFor();
  await signedIn(page, [...SCHOOL, 'club-campus']);
  // 1. 탭 열기: 연합 동아리는 구독 전이라 보이지 않는다.
  await page.getByRole('button', { name: /^동아리·학회/ }).first().click();
  await expect(page).toHaveURL(/tab=club/);
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: '연합' })).toHaveCount(0);
  await expect(rows.first()).toContainText('중앙동아리');   // 분류가 메타 글자로 보인다
  // 다른 공지 탭과 같은 모양이다. 모집 공고/동아리 전환도, 올리기 단추도 없고 거르기 이름만 '공고'다.
  await expect(page.getByRole('radio', { name: /^(모집 공고|동아리)$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '모집 공고 올리기' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '읽지 않은 공고만' })).toBeVisible();
  await expect(page.getByRole('button', { name: '인턴십 충족만' })).toHaveCount(0);
  // 2. 분류: 휴대폰은 첫 묶음 머리의 고르기, PC는 왼쪽 메뉴. 연합을 켜기 전에도 분류는 같고, 빈 목록에 켜는 길을 보인다.
  const pickKind = async (from: string, name: string) => {
    if (!mobile) return page.locator('.sidebar').getByRole('button', { name, exact: true }).click();
    await page.locator('.group-head .board-picker').getByRole('button', { name: `분류: ${from}` }).click();
    await page.locator('.board-option', { hasText: name }).click();
  };
  await pickKind('모든 분류', '연합');
  await expect(page.getByText('외부 연합 동아리는 꺼져 있어요')).toBeVisible();
  await pickKind('연합', '학회');
  await expect(rows).toHaveCount(1);
  // 3. 열기 → 위쪽(휴대폰은 아래) 단추는 인턴 공고와 같은 저장·공유·원문 열기, 지원 링크가 있으면 주 단추가 지원하기, 원문은 본문의 보조 단추
  await patchApp(page, { clubMeta: { 'club-campus/9103': { apply: 'https://forms.gle/club9103', always: false } } });
  await rows.first().click();
  const detail = mobile ? '.read-actions' : '.detail-pane';
  const apply = page.locator(detail).getByRole('link', { name: '지원하기' });
  await expect(apply).toBeVisible();
  await expect(apply).toHaveAttribute('href', APPLY);
  await expect(apply).toHaveAttribute('rel', /noreferrer/);
  await expect(page.locator('notice-detail-screen').getByRole('link', { name: '원문 열기' })).toHaveAttribute('href', 'https://blog.naver.com/club9103/9103');
  await expect(page.locator(detail).getByRole('button', { name: '공유하기' })).toBeVisible();
  // 4. 설정 › 알림에서 연합 동아리를 켜면 분류에 연합 동아리가 생긴다.
  await page.goto('/?view=settings&section=notifications&api=sample/api/v1');
  await page.locator('platform-settings-screen').waitFor();
  await page.waitForLoadState('networkidle');
  await signedIn(page, [...SCHOOL, 'club-campus']);
  await patchApp(page, { toggleSubscription: 'fn:toggle', setClubNotify: 'fn:notify' });
  await expect(page.getByText('학교 밖 단체예요. 종교·정치 단체도 있어요.')).toBeVisible();
  await page.getByRole('switch', { name: /외부 연합 동아리 받기/ }).click();
  expect(await page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls)).toEqual([['toggle', 'club-federation', true]]);
  await patchApp(page, { subscriptions: [...SCHOOL, 'club-campus', 'club-federation'] });
  // 구독해도 알림은 꺼진 채이고, 따로 켠다.
  const notify = page.getByRole('switch', { name: /연합 동아리 모집 알림/ });
  await expect(notify).not.toBeChecked();
  await notify.click();
  expect(await page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls.at(-1))).toEqual(['notify', 'club-federation', true]);
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { openTab(tab: string): void }).openTab('club'));
  await expect(rows).toHaveCount(4);
  // 메뉴 숫자와 목록 줄 수가 같다(연합 동아리를 구독한 뒤에도).
  expect(await page.evaluate(() => (document.querySelector('notice-app') as unknown as { tabCount(tab: string): number }).tabCount('club'))).toBe(4);
  await pickKind('모든 분류', '연합');
  await expect(rows).toHaveCount(1);
});

test('상시 모집은 마감 자리에 보이고 지원서가 없으면 원문 링크만 남는다', async ({ page }) => {
  await routeClub(page);
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES);
    data.notices.push({ ...post(9105, 'club-campus', '[시험동아리] 상시 모집', '중앙동아리'), deadline: null });
    await route.fulfill({ response: res, json: data });
  });
  await page.goto('/?api=sample/api/v1&tab=club');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await signedIn(page, [...SCHOOL, 'club-campus']);
  await patchApp(page, { clubMeta: { 'club-campus/9105': { apply: null, always: true } }, view: 'club', listTab: 'club' });
  await page.locator('notice-rows-screen a.row', { hasText: '상시 모집' }).first().click();
  await expect(page.getByText('상시 모집', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: '지원하기' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '원문 열기' }).first()).toBeVisible();
});

// 사용자 요청(2026-12-23): 동아리·학회 탭은 인턴 공고 탭과 조각 하나하나까지 같아야 한다.
test('동아리·학회는 인턴 공고와 같은 줄 메타, 기본 정렬, 상세 단추, 상세 구역 순서를 쓴다', async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === 'mobile';
  await routeClub(page);
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES, { id: 'ext-intern', name: '시험 채용', url: 'https://example.com/', external: true });
    data.notices.push(...NOTICES, { ...post(9201, 'ext-intern', '[시험회사] 인턴 모집', '채용'), url: 'https://example.com/9201' });
    await route.fulfill({ response: res, json: data });
  });
  await page.route('**/notices/ext-intern/*.json', (route) => route.fulfill({ json: {
    version: 1, id: 'ext', summary: null, body: '인턴을 모집해요', body_html: '<p>인턴을 모집해요</p>', attachments: [] } }));
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await signedIn(page, [...SCHOOL, 'club-campus']);
  const measure = async (tab: string, title: string) => {
    await page.evaluate((id) => (document.querySelector('notice-app') as unknown as { openTab(tab: string): void }).openTab(id), tab);
    const row = page.locator('notice-rows-screen a.row', { hasText: title });
    await expect(row).toBeVisible();
    await expect(page.getByRole('button', { name: '읽지 않은 공고만' })).toBeVisible();   // 인턴 공고와 동아리·학회 모두 '공고'
    const meta = await row.locator('.meta > span').evaluateAll((els) => els.map((el) => { const c = getComputedStyle(el); return [c.color, c.fontWeight, c.fontSize, c.lineHeight].join(' '); }));
    const sort = await page.getByRole('button', { name: /^정렬:/ }).getAttribute('aria-label') ?? await page.getByRole('button', { name: /^정렬:/ }).textContent();
    await row.click();
    const detail = page.locator('notice-detail-screen .detail').first();
    await expect(detail).toContainText('모집해요');
    const sections = await detail.evaluate((el) => [...el.children].map((child) => `${child.tagName}.${child.classList[0] ?? ''}`));
    const bar = mobile ? '.read-actions' : '.detail-pane';
    const buttons = await page.locator(`${bar} :is(.save-button, .share-button, a.solid-button)`).evaluateAll((els) => els.map((el) => [el.getAttribute('aria-label') ?? el.textContent, el.className, el.getAttribute('aria-keyshortcuts'), Math.round(el.getBoundingClientRect().height)]));
    if (mobile) { await page.evaluate(() => history.back()); await expect(row).toBeVisible(); }
    return { meta, sort, sections, buttons };
  };
  const intern = await measure('intern', '[시험회사] 인턴 모집');
  const club = await measure('club', '중앙 신입부원 모집');
  expect(intern.buttons).toHaveLength(3);
  expect(club.buttons).toEqual(intern.buttons);
  expect(club.meta).toEqual(intern.meta);
  expect(club.sort).toBe(intern.sort);
  expect(club.sort).toContain('최신순');
  expect(club.sections).toEqual(intern.sections);
  // 학회도 다른 분류와 같은 회색 글자다(강조색·굵기 없음).
  const colors = await page.locator('notice-rows-screen a.row .cat').evaluateAll((els) => [...new Set(els.map((el) => `${getComputedStyle(el).color} ${getComputedStyle(el).fontWeight}`))]);
  expect(colors).toHaveLength(1);
});

for (const [name, apply, expected] of [['지원 링크가 있으면 그 링크', APPLY, APPLY], ['지원 링크가 없으면 원문', null, 'https://blog.naver.com/club9103/9103']] as const) {
  test(`Enter는 ${name}를 연다`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', '키보드는 넓은 화면에서만 본다');
    await routeClub(page);
    await page.goto('/?api=sample/api/v1');
    await page.locator('notice-rows-screen a.row').first().waitFor();
    await signedIn(page, [...SCHOOL, 'club-campus']);
    await patchApp(page, { clubMeta: { 'club-campus/9103': { apply, always: false } } });
    await page.evaluate(() => {
      const w = window as unknown as { opened: string[] };
      w.opened = [];
      window.open = ((url: string) => { w.opened.push(url); return null; }) as typeof window.open;
      (document.querySelector('notice-app') as unknown as { openTab(tab: string): void }).openTab('club');
    });
    await page.locator('notice-rows-screen a.row', { hasText: '학회 신입 모집' }).click();
    await expect(page.locator('.detail-pane').getByRole('link', { name: apply ? '지원하기' : '원문 열기' })).toHaveAttribute('href', expected);
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual([expected]);
  });
}
