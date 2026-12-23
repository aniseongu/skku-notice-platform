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
  // 2. 분류 학회
  if (mobile) {
    await expect(page.getByRole('radio', { name: '연합', exact: true })).toHaveCount(0);
    await page.getByRole('radio', { name: '학회', exact: true }).click();
  } else {
    await expect(page.locator('.sidebar').getByRole('button', { name: '연합 동아리', exact: true })).toHaveCount(0);
    await page.locator('.sidebar').getByRole('button', { name: '학회', exact: true }).click();
  }
  await expect(rows).toHaveCount(1);
  // 3. 열기 → 지원하기(검사를 통과한 지원서 주소)와 원문 링크, 공유 단추 없음
  await patchApp(page, { clubMeta: { 'club-campus/9103': { apply: 'https://forms.gle/club9103', always: false } } });
  await rows.first().click();
  const detail = mobile ? '.read-actions' : '.detail-pane';
  if (mobile) await expect(page.locator('.reading').getByRole('link', { name: '원문 열기' })).toBeVisible();   // 휴대폰은 보조 링크가 본문(마감 아래)에 있다
  const apply = page.locator(detail).getByRole('link', { name: '지원하기' });
  await expect(apply).toBeVisible();
  await expect(apply).toHaveAttribute('href', APPLY);
  await expect(apply).toHaveAttribute('rel', /noreferrer/);
  await expect(page.locator(mobile ? '.reading' : detail).getByRole('link', { name: '원문 열기' })).toHaveAttribute('href', 'https://blog.naver.com/club9103/9103');
  await expect(page.locator(detail).getByRole('button', { name: '공유하기' })).toHaveCount(0);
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
  await expect(rows.filter({ hasText: '학회' }).locator('.cat')).toHaveCSS('font-weight', '500');
  if (mobile) {
    await page.getByRole('radio', { name: '연합', exact: true }).click();
  } else await page.locator('.sidebar').getByRole('button', { name: '연합 동아리', exact: true }).click();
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
