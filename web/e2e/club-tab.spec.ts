import { readFile } from 'node:fs/promises';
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

test('로그인 전에는 동아리·학회 탭이 없고, 로그인하면 구독하지 않아도 있다', async ({ page }) => {
  await routeClub(page);
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  const tab = page.getByRole('button', { name: /^동아리·학회/ });
  await expect(tab).toHaveCount(0);
  await page.keyboard.press('5');
  await expect(page).not.toHaveURL(/tab=club/);
  await signedIn(page, SCHOOL);
  await expect(tab.first()).toBeVisible();
  await page.keyboard.press('5');
  await expect(page).toHaveURL(/tab=club/);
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
  await expect(rows.first().locator('.meta > span')).toHaveText(['교내', '중앙동아리']);   // 교내 글은 '교내'와 분류
  // 다른 공지 탭과 같은 모양이다. 모집 공고/동아리 전환은 없고 올리기 단추는 제목·도구 줄에 하나다.
  await expect(page.getByRole('radio', { name: /^(모집 공고|동아리)$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '모집 공고 올리기', exact: true }).and(page.locator(':not(aside *)')).locator('visible=true')).toHaveCount(1);
  // 휴대폰의 올리기 단추는 바탕 없이 옆의 "선택"과 같은 색이다. 360px에서도 옆의 "선택"과 한 줄에 들어간다.
  if (mobile) {
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: size.height });
    const look = (name: string) => page.locator('.view-options').getByRole('button', { name, exact: true }).evaluate((el) => { const box = el.getBoundingClientRect(); return { center: Math.round(box.top + box.height / 2), height: Math.round(box.height) }; });
    const post = await look('모집 공고 올리기');
    expect(post.center).toBe((await look('선택')).center);
    expect(post.height).toBeGreaterThanOrEqual(44);
    const face = await page.locator('.view-options .club-post > span').evaluate((el) => { const c = getComputedStyle(el); return { color: c.color, background: c.backgroundColor }; });
    expect(face.color).toBe(await page.locator('.view-options').getByRole('button', { name: '선택', exact: true }).evaluate((el) => getComputedStyle(el).color));
    expect(face.background).toBe('rgba(0, 0, 0, 0)');   // 올리기 단추는 색을 채우지 않는다.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    if (process.env.CAP) await page.screenshot({ path: `${process.env.CAP}/360.png` });
    await page.setViewportSize(size);
  }
  if (process.env.CAP) await page.screenshot({ path: `${process.env.CAP}/${mobile ? 412 : 1440}.png` });
  await expect(page.getByRole('button', { name: '읽지 않은 공고만' })).toBeVisible();
  await expect(page.getByRole('button', { name: '인턴십 충족만' })).toHaveCount(0);
  // 2. 분류: 휴대폰은 첫 묶음 머리의 고르기, PC는 왼쪽 메뉴. 연합을 켜기 전에도 분류는 같고, 빈 목록에 켜는 길을 보인다.
  const pickKind = async (from: string, name: string) => {
    if (!mobile) return page.locator('.sidebar').getByRole('button', { name, exact: true }).click();
    await page.locator('.group-head .board-picker').getByRole('button', { name: `분류: ${from}` }).click();
    await page.locator('.board-option:not(.board-more)', { hasText: name }).click();
  };
  await pickKind('모든 분류', '외부 연합');
  await expect(page.getByText('외부 연합 동아리는 꺼져 있어요')).toBeVisible();
  await pickKind('외부 연합', '학회');
  await expect(rows).toHaveCount(1);
  // 3. 열기 → 위쪽(휴대폰은 아래) 단추는 인턴 공고와 같은 저장·공유·원문 열기, 지원 링크가 있으면 주 단추가 지원하기, 원문은 본문의 보조 단추
  await patchApp(page, { clubMeta: { 'club-campus/9103': { apply: 'https://forms.gle/club9103', always: false } } });
  await rows.first().click();
  const detail = mobile ? '.read-actions' : '.detail-pane';
  const apply = page.locator(detail).getByRole('link', { name: '지원하기' });
  await expect(apply).toBeVisible();
  await expect(apply).toHaveAttribute('href', APPLY);
  await expect(apply).toHaveAttribute('rel', /noreferrer/);
  await expect(page.locator(detail).getByRole('link', { name: '원문 열기' })).toHaveAttribute('href', 'https://blog.naver.com/club9103/9103');
  await expect(page.locator(detail).getByRole('button', { name: '공유하기' })).toBeVisible();
  // 원문 열기는 지원하기 바로 왼쪽에 같은 높이·글자로 있고, 본문 쪽에는 단추가 없다. 휴대폰 360px과 좁은 PC 상세 칸(1080px)에서도 넘치지 않는다.
  await expect(page.locator('notice-detail-screen a.ghost-button, notice-detail-screen a.solid-button')).toHaveCount(0);
  for (const width of mobile ? [360, 412] : [1080, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const pair = page.locator(`${detail} :is(a.ghost-button, a.solid-button)`);
    await expect(pair).toHaveCount(2);
    const boxes = await pair.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); const c = getComputedStyle(el); return { name: el.textContent ?? '', top: Math.round(r.top), right: r.right, height: Math.round(r.height), size: c.fontSize, radius: c.borderRadius, clipped: el.scrollWidth > el.clientWidth }; }));
    expect(boxes[0].name).toContain('원문 열기');
    expect(boxes[1].name).toContain('지원하기');
    expect([boxes[1].top, boxes[1].height, boxes[1].size, boxes[1].radius]).toEqual([boxes[0].top, boxes[0].height, boxes[0].size, boxes[0].radius]);
    expect(boxes.map((box) => box.clipped)).toEqual([false, false]);
    expect(boxes[1].right).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (!mobile) expect(await page.locator('.detail-pane').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  }
  // 4. 설정 › 동아리·학회에서 연합 동아리를 켜면 분류에 연합 동아리가 생긴다.
  await page.goto('/?view=settings&section=club&api=sample/api/v1');
  await page.locator('platform-settings-screen').waitFor();
  await page.waitForLoadState('networkidle');
  await signedIn(page, [...SCHOOL, 'club-campus']);
  await patchApp(page, { toggleSubscription: 'fn:toggle', setClubNotify: 'fn:notify' });
  await expect(page.getByRole('switch', { name: /외부 연합 동아리 받기/ })).toContainText('학교 밖 단체예요. 종교·정치 단체도 있어요');   // 주의 문장은 그 스위치의 설명
  await expect(page.getByRole('switch', { name: /교내 새 모집 글 모두 알림/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /알림 받을 동아리/ })).toBeVisible();
  await page.getByRole('switch', { name: /외부 연합 동아리 받기/ }).click();
  expect(await page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls)).toEqual([['toggle', 'club-federation', true]]);
  await patchApp(page, { subscriptions: [...SCHOOL, 'club-campus', 'club-federation'] });
  // 구독해도 알림은 꺼진 채이고, 따로 켠다.
  const notify = page.getByRole('switch', { name: /연합 새 모집 글 모두 알림/ });
  await expect(notify).not.toBeChecked();
  await notify.click();
  expect(await page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls.at(-1))).toEqual(['notify', 'club-federation', true]);
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { openTab(tab: string): void }).openTab('club'));
  await expect(rows).toHaveCount(4);
  // 메뉴 숫자와 목록 줄 수가 같다(연합 동아리를 구독한 뒤에도).
  expect(await page.evaluate(() => (document.querySelector('notice-app') as unknown as { tabCount(tab: string): number }).tabCount('club'))).toBe(4);
  await pickKind('모든 분류', '외부 연합');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator('.meta > span')).toHaveText(['외부 연합']);   // 외부 연합은 분류 줄이 없다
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

test('분류를 모르는 교내 글은 "교내"만, 상시 모집 글은 D-day 자리에 "상시"', async ({ page }) => {
  await routeClub(page);
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES);
    data.notices.push({ ...post(9106, 'club-campus', '[시험동아리] 분류 없는 상시 모집', 'unknown'), deadline: null });
    await route.fulfill({ response: res, json: data });
  });
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.evaluate(() => { (document.querySelector('notice-app') as unknown as AppHandle).clubApi = { alwaysOpen: async (ids: string[]) => ids }; });
  await signedIn(page, [...SCHOOL, 'club-campus']);
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { openTab(tab: string): void }).openTab('club'));
  const row = page.locator('notice-rows-screen a.row', { hasText: '분류 없는' });
  await expect(row.locator('.meta > span')).toHaveText(['교내']);
  await expect(row.locator('.dday')).toHaveText('상시');
});

test('저장 탭은 동아리 글임을 알 수 있게 "교내 동아리"로 적는다', async ({ page }) => {
  await routeClub(page);
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await signedIn(page, [...SCHOOL, 'club-campus', 'club-federation']);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { saved: unknown[]; notices: { id: string }[]; openTab(tab: string): void };
    app.saved = app.notices.filter((n) => n.id === 'club-campus/9101' || n.id === 'club-federation/9104').map((n) => { const { first_seen: _f, ...rest } = n as { id: string; first_seen?: string }; return { ...rest, saved_at: new Date().toISOString() }; });
    app.openTab('saved');
  });
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.filter({ hasText: '중앙 신입부원' }).locator('.meta > span')).toHaveText(['교내 동아리', '중앙동아리']);
  await expect(rows.filter({ hasText: '연합 동아리 모집' }).locator('.meta > span')).toHaveText(['외부 연합 동아리']);
});

test('주소로 동아리·학회 탭에 바로 들어오면 직전에 보던 인턴 공고 상세를 되살리지 않고, 같은 탭 새로고침은 되살린다', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', '상세 칸은 넓은 화면에만 있다');
  await routeClub(page);
  await page.route('**/notices.json', async (route) => {
    const data = JSON.parse(await readFile(new URL('../sample/api/v1/notices.json', import.meta.url), 'utf8'));
    data.sources.push(...SOURCES, { id: 'ext-intern', name: '시험 채용', url: 'https://example.com/', external: true });
    data.notices.push(...NOTICES, { ...post(9201, 'ext-intern', '[시험회사] 인턴 모집', '채용'), url: 'https://example.com/9201' });
    await route.fulfill({ json: data });
  });
  await page.route('**/notices/ext-intern/*.json', (route) => route.fulfill({ json: { version: 1, id: 'ext', summary: null, body: '인턴', body_html: '<p>인턴</p>', attachments: [] } }));
  await page.goto('/?api=sample/api/v1&tab=intern');
  await page.locator('notice-rows-screen a.row', { hasText: '[시험회사]' }).click();
  const detail = page.locator('.detail-pane .detail-title');
  await expect(detail).toContainText('[시험회사]');
  await page.reload();
  await expect(detail).toContainText('[시험회사]');
  await page.goto('/?api=sample/api/v1&tab=club');
  // 로그인 전이라 동아리 목록은 비어도, 다른 종류의 공고 상세는 옆에 없다.
  await expect.poll(() => page.evaluate(() => (document.querySelector('notice-app') as unknown as { selectedId: string | null }).selectedId)).toBe(null);
  await expect(page.locator('.detail-pane .detail-title').filter({ hasText: '[시험회사]' })).toHaveCount(0);
});

const openClubSettings = async (page: Page, section: string, patch: Record<string, unknown> = {}) => {
  await routeClub(page);
  await page.goto(`/?view=settings${section}&api=sample/api/v1`);
  const screen = page.locator('platform-settings-screen');
  await screen.waitFor();
  await page.waitForLoadState('networkidle');
  await signedIn(page, [...SCHOOL, 'club-campus', 'club-federation']);
  const device = { id: 'd1', endpoint: 'https://fcm.googleapis.com/a', name: 'Windows · Whale', canvasMode: 'off', createdAt: '2026-11-07T10:00:00Z', alertAllNew: false };
  await patchApp(page, { pushStatus: 'on', devices: [device], devicesLoaded: true, thisDeviceId: 'd1', questionReplies: true, teamActivity: true,
    notifyKinds: { school: false, coop: true, intern: false }, clubFollowCount: 2, loadClubFollowCount: 'fn:count', loadClubDir: 'fn:dir', loadClubDirectory: 'fn:directory', loadClubOperator: 'fn:op', loadClubPosts: 'fn:posts', openClubForm: 'fn:form', closeClubPost: 'fn:close', withdrawClub: 'fn:withdraw',
    refreshDevices: 'fn:refresh', setNotifyKind: 'fn:kind', setClubNotify: 'fn:notify', toggleSubscription: 'fn:toggle', setQuestionReplies: 'fn:replies', setTeamActivity: 'fn:team', ...patch });
  return screen;
};
const rowNames = (screen: import('@playwright/test').Locator, name: string) => screen.getByRole('region', { name }).locator('[role=switch], a.settings-link').evaluateAll((nodes) =>
  nodes.map((node) => node.querySelector('.setting-name, .switch-name')?.textContent ?? node.querySelector('span span')?.textContent ?? node.getAttribute('aria-label') ?? ''));

test('설정 › 알림: 동아리 모집 알림 스위치가 있고(연합을 받으면 연합 줄도) 관심 동아리 줄은 없다', async ({ page }) => {
  const screen = await openClubSettings(page, '&section=notifications');
  await expect(screen.locator('h2.settings-head')).toHaveText(['이 기기', '받을 알림', '내 활동', '알림 기기']);
  const receive = await rowNames(screen, '받을 알림');
  expect(receive).toHaveLength(5);   // 연합을 받고 있어 연합 줄도 있고, 맨 아래는 받을 게시판으로 가는 줄
  ['성균관대 공지', '인턴 공고', '교내 새 모집 글 모두 알림', '연합 새 모집 글 모두 알림', '받을 게시판'].forEach((label, index) => expect(receive[index]).toContain(label));
  await expect(screen.getByRole('link', { name: /알림 받을 동아리/ })).toHaveCount(0);
});

test('설정 홈 → 동아리·학회 → 관심 동아리 → 뒤로, 모집 알림은 알림 쪽과 같은 값', async ({ page }) => {
  const mine = { reason: null, official: false, clubName: '시험동아리', category: 'central', deadline: null, alwaysOpen: true, applyUrl: '', instagramUrl: '', body: '모집해요', editTitle: null };
  const posts = { status: 'ready', rows: [
    { ...mine, ref: 'club-campus/1', noticeId: 'club-campus/1', title: '우리 동아리 모집', state: 'open' },
    { ...mine, ref: 'review/2', noticeId: null, title: '확인 중인 글', state: 'review' },
    { ...mine, ref: 'review/3', noticeId: null, title: '돌아온 글', state: 'rejected', reason: 'ad' },
  ] };
  const screen = await openClubSettings(page, '', { clubPosts: posts, openMyClubPost: 'fn:mine', setClubNotify: 'fn:notify' });
  await screen.getByRole('link', { name: '알림과 내 글' }).click();
  await expect(page).toHaveURL(/section=club(&|$)/);
  await expect(screen.locator('h2.settings-head')).toHaveText(['볼 글', '알림', '내가 올린 글']);
  await expect(screen.getByRole('switch', { name: /연합 새 모집 글 모두 알림/ })).toBeVisible();
  const list = screen.getByRole('region', { name: '내가 올린 글' }).getByRole('listitem');
  await expect(list).toHaveText([/^우리 동아리 모집올라감/, /^확인 중인 글확인 중/, /^돌아온 글돌려보냄광고·홍보성 글이에요/]);
  const calls = (name: string) => page.evaluate((n) => (window as unknown as { calls: unknown[][] }).calls.filter((call) => call[0] === n), name);
  await list.nth(1).getByRole('button', { name: '고치기' }).click();
  expect(await calls('form')).toHaveLength(1);
  await list.first().getByRole('button', { name: '더 보기 메뉴' }).click();
  await list.first().getByRole('button', { name: '마감' }).click();
  await list.first().getByRole('button', { name: '마감' }).click();
  expect(await calls('close')).toEqual([['close', 'club-campus/1']]);
  await list.nth(1).getByRole('button', { name: '더 보기 메뉴' }).click();
  await expect(list.nth(1).getByRole('button', { name: '마감' })).toHaveCount(0);
  await list.nth(1).getByRole('button', { name: '내리기' }).click();
  await list.nth(1).getByRole('button', { name: '내리기' }).click();
  expect(await calls('withdraw')).toEqual([['withdraw', 'review/2']]);
  await list.first().getByRole('button', { name: /우리 동아리 모집/ }).click();
  expect(await page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls.filter((call) => call[0] === 'mine').length)).toBe(1);
  await screen.getByRole('switch', { name: /교내 새 모집 글 모두 알림/ }).click();
  expect(await page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls.filter((call) => call[0] === 'notify'))).toEqual([['notify', 'club-campus', true]]);
  const follows = screen.getByRole('link', { name: /알림 받을 동아리/ });
  await expect(follows).toContainText('2곳');
  await follows.click();
  await expect(page).toHaveURL(/section=clubs/);
  await page.goBack();
  await expect(page).toHaveURL(/section=club(&|$)/);
  await expect(follows).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/section=/);
  // 같은 값: 앱 상태를 바꾸면 두 쪽의 스위치가 함께 바뀐다.
  await patchApp(page, { clubNotify: { 'club-campus': true } });
  await screen.getByRole('link', { name: /^알림/ }).first().click();
  await expect(screen.getByRole('switch', { name: /교내 새 모집 글 모두 알림/ })).toBeChecked();
  await page.goBack();
  await screen.getByRole('link', { name: '알림과 내 글' }).click();
  await expect(screen.getByRole('switch', { name: /교내 새 모집 글 모두 알림/ })).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('예전 주소 section=clubs는 그대로 동아리 고르기 쪽이다', async ({ page }) => {
  const screen = await openClubSettings(page, '&section=clubs');
  await expect(page.locator('.club-directory')).toBeVisible();
  await expect(page.getByRole('heading', { name: '알림 받을 동아리' }).locator('visible=true').first()).toBeVisible();
});
