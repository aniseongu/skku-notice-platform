import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

// 동아리 찾기: 모집 공고 | 동아리 전환, 관심 스위치, 운영진 신청, 운영진 공식 공고, 모집 중 확인. 서버 호출은 clubApi를 바꿔 기록한다.
type AppHandle = Record<string, unknown>;
const SOURCES = [{ id: 'club-campus', name: '동아리·학회', url: 'https://skku-notice-platform.pages.dev/?club=campus', club: true }];
const NOTICE = { id: 'club-campus/9301', article_no: '9301', title: '[코딩동아리] 공식 신입부원 모집', category: '중앙동아리', deadline: '2099-12-31T14:59:00+00:00', source_id: 'club-campus',
  url: 'https://www.instagram.com/p/Cabc123/', posted_on: '2026-12-20', pinned: false, first_seen: '2026-12-20T09:00:00+09:00' };
const SCHOOL = ['skku-notice01', 'cse-notice'];

async function setup(page: Page, opts: { operator?: boolean; fail?: string[] } = {}) {
  // 원본을 서버에서 다시 받지 않고(route.fetch는 시험이 끝날 때 응답이 먼저 버려질 수 있다) 시험마다 파일을 읽어 만든다.
  await page.route('**/notices.json', async (route) => {
    const data = JSON.parse(await readFile(new URL('../sample/api/v1/notices.json', import.meta.url), 'utf8'));
    data.sources.push(...SOURCES);
    data.notices.push(NOTICE);
    await route.fulfill({ json: data });
  });
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: { version: 1, id: 'club', summary: null, body: '모집해요', body_html: '<p>모집해요</p>', attachments: [] } }));
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.evaluate(({ school, operator, fail }) => {
    const app = document.querySelector('notice-app') as unknown as AppHandle & { calls: unknown[][] };
    const w = window as unknown as { calls: unknown[][] };
    w.calls = [];
    const rec = (name: string, ...args: unknown[]) => { w.calls.push([name, ...args]); };
    const clubs = [
      { id: 1, name: '코딩 동아리', kind: 'central', campus: '자과', org: null, summary: '알고리즘 스터디', links: [{ type: 'instagram', url: 'https://www.instagram.com/coding_club/' }], op_summary: null, op_links: [] },
      { id: 2, name: '독서 학회', kind: 'academic', campus: '인사', org: null, summary: '', links: [], op_summary: '매주 한 권을 읽어요', op_links: [] },
    ];
    let requests: unknown[] = [];
    app.clubApi = {
      loadClubs: async () => clubs, loadFollows: async () => [], loadOpen: async () => new Map([[1, [{ noticeId: 'club-campus/9301', status: 'open' }]]]),
      follow: async (_u: string, id: number) => { rec('follow', id); if (fail.includes(String(id))) throw { message: 'club_follow_limit' }; },
      unfollow: async (_u: string, id: number) => { rec('unfollow', id); },
      myOperatorClubs: async () => operator ? [1] : [], myOperatorRequests: async () => requests,
      requestOperator: async (clubId: number, _n: string | null, message: string) => { rec('request', clubId, message); requests = [{ id: 7, club_id: clubId, new_club_name: null, status: 'pending', created_at: new Date().toISOString(), decided_at: null, reject_reason: null }]; return 7; },
      updateProfile: async (id: number, summary: string, links: unknown) => { rec('profile', id, summary, links); },
      postOfficial: async (id: number, input: unknown) => { rec('post', id, input); return 'club-campus/9400'; },
      lastPost: async () => ({ apply_url: 'https://forms.gle/last1', instagram_url: null, summary: '지난번 소개', always_open: false, posted_on: '2026-11-01', body: '지난번 모집 글' }),
      followerCount: async () => 3,
      closeRecruitment: async (id: string) => { rec('close', id); }, confirmOpen: async (id: string) => { rec('confirm', id); },
      noticeStatus: async () => null,
    };
    app.settingsReady = () => true;
    Object.assign(app, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: true, subscriptions: [...school, 'club-campus'], subscriptionsLoading: false, subscriptionsError: '' });
    if (operator) app.clubDir = { ...(app.clubDir as object), opClubs: new Set([1]), opReady: true };
  }, { school: SCHOOL, operator: !!opts.operator, fail: opts.fail ?? [] });
  await page.getByRole('button', { name: /^동아리·학회/ }).first().click();
}
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls);
// 설정 › 동아리·학회 › 관심 동아리. 주입한 상태가 남도록 화면을 새로 열지 않고 눌러서 간다.
const toDirectory = async (page: Page) => {
  await page.getByRole('button', { name: '설정', exact: true }).locator('visible=true').click();
  await page.locator('platform-settings-screen').getByRole('link', { name: /^동아리·학회/ }).click();
  await page.locator('platform-settings-screen').getByRole('link', { name: /동아리 고르기/ }).click();
  await expect(page).toHaveURL(/section=clubs/);
  await expect(page.getByRole('heading', { name: '알림 받을 동아리' }).locator('visible=true').first()).toBeVisible();
  await expect(page.locator('.club-group').first()).toBeVisible();
};
const CENTRAL = '중앙동아리 · 자과캠퍼스';
const groupHead = (page: Page, label: string) => page.getByRole('button', { name: new RegExp(`^${label} \\d+$`) });
const openGroup = async (page: Page, label = CENTRAL) => {
  await groupHead(page, label).click();
  await expect(page.getByRole('list', { name: label })).toBeVisible();
};

test('동아리 고르기: 처음은 묶음 제목만 → 펼치기 → 스위치, 켜도 누른 줄은 그 자리다', async ({ page }) => {
  await setup(page);
  await toDirectory(page);
  await expect(page.getByRole('switch')).toHaveCount(0);   // 고른 곳이 없으면 묶음은 모두 접혀 있고 "알림 받는" 묶음도 없다
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(groupHead(page, '알림 받는 동아리')).toHaveCount(0);
  await groupHead(page, CENTRAL).focus();
  await page.keyboard.press('Enter');   // 키보드로도 펼친다
  await expect(groupHead(page, CENTRAL)).toHaveAttribute('aria-expanded', 'true');
  const item = page.getByRole('list', { name: CENTRAL }).getByRole('listitem');
  await expect(item).toContainText('모집 중');
  await expect(item).toContainText('알고리즘 스터디');
  await expect(item).not.toContainText('중앙동아리');   // 분류·캠퍼스는 묶음 제목에만
  const sw = page.getByRole('switch', { name: '코딩 동아리 알림 받기' });
  await expect(sw).toHaveText('');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  const top = (await sw.boundingBox())!.y;
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  expect((await sw.boundingBox())!.y).toBe(top);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  expect(await calls(page)).toEqual([['follow', 1], ['unfollow', 1]]);
  for (const width of [360, 412]) {
    if (page.viewportSize()!.width >= 720) break;
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    for (const target of [groupHead(page, CENTRAL), sw, item.getByRole('button')]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  // 검색하면 접혀 있던 묶음의 결과도 바로 보이고 빈 묶음은 숨는다.
  await page.getByRole('searchbox', { name: '동아리 검색' }).first().fill('독서');
  await expect(page.getByRole('switch', { name: '독서 학회 알림 받기' })).toBeVisible();
  await expect(page.getByRole('list', { name: CENTRAL })).toHaveCount(0);
  await page.getByRole('searchbox', { name: '동아리 검색' }).first().fill('없는 이름');
  await expect(page.getByText(/에 맞는 동아리가 없어요/)).toBeVisible();
});

test('알림 받는 동아리는 처음부터 펼쳐 있고, 끈 줄은 남아 되돌리며, 아래에서 켜도 위는 늘지 않는다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> };
    app.clubApi.loadFollows = async () => [1];
  });
  await toDirectory(page);
  const mine = page.getByRole('list', { name: '알림 받는 동아리' });
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await expect(mine).toContainText('중앙동아리 · 자과캠퍼스');
  const sw = mine.getByRole('switch', { name: '코딩 동아리 알림 받기' });
  await sw.click();
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText(/0$/);
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await sw.click();
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText(/1$/);
  await openGroup(page, '학회');
  await page.getByRole('list', { name: '학회' }).getByRole('switch').click();
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText(/2$/);
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await groupHead(page, '알림 받는 동아리').click();
  await openGroup(page, '알림 받는 동아리');
  await expect(mine.getByRole('listitem')).toHaveCount(2);
});

test('동아리 상세의 모집 글을 누르면 설정을 닫고 동아리·학회 탭의 그 공지를 연다', async ({ page }) => {
  await setup(page);
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  await page.getByRole('dialog', { name: '코딩 동아리' }).getByRole('button', { name: /코딩동아리\] 공식/ }).click();
  await expect(page).toHaveURL(/tab=club/);
  await expect(page).not.toHaveURL(/view=settings/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /코딩동아리\] 공식/ }).locator('visible=true').first()).toBeVisible();
});

test('관심이 100개를 넘으면 스위치가 되돌아가고 이유를 알려 준다', async ({ page }) => {
  await setup(page, { fail: ['2'] });
  await toDirectory(page);
  await openGroup(page, '학회');
  const sw = page.getByRole('switch', { name: '독서 학회 알림 받기' });
  await sw.click();
  await expect(page.locator('.toast')).toContainText('100개까지');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
});

test('운영진 신청: 상세 → 운영진이에요 → 메시지 → 신청 → 신청했어요', async ({ page }) => {
  await setup(page);
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  const sheet = page.getByRole('dialog', { name: '코딩 동아리' });
  await expect(sheet.getByRole('link', { name: '인스타그램' })).toHaveAttribute('href', 'https://www.instagram.com/coding_club/');
  await expect(sheet.getByRole('button', { name: /코딩동아리\] 공식/ })).toBeVisible();   // 모집 글 목록
  await expect(sheet.getByRole('heading', { name: '운영진' })).toHaveCount(0);
  await sheet.getByRole('button', { name: '이 동아리 운영진이에요' }).click();
  await sheet.getByRole('button', { name: '신청하기' }).click();
  await expect(sheet.getByRole('alert')).toContainText('한 줄');
  await sheet.getByLabel('운영진 확인 메시지').fill('이번 학기 회장이에요');
  await sheet.getByRole('button', { name: '신청하기' }).click();
  await expect(sheet.getByRole('status')).toContainText('신청했어요');
  expect(await calls(page)).toEqual([['request', 1, '이번 학기 회장이에요']]);
});

test('운영진: 지난 공고 불러오기 → 올리기 → 알림 받을 인원', async ({ page }) => {
  await setup(page, { operator: true });
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  const sheet = page.getByRole('dialog', { name: '코딩 동아리' });
  await expect(sheet.getByRole('button', { name: '이 동아리 운영진이에요' })).toHaveCount(0);
  await sheet.getByRole('button', { name: '공식 공고 올리기' }).click();
  await sheet.getByRole('button', { name: '지난 공고 불러오기' }).click();
  await expect(sheet.getByLabel('지원 링크 (선택)')).toHaveValue('https://forms.gle/last1');
  await expect(sheet.getByRole('textbox', { name: /^본문/ })).toHaveValue('지난번 소개\n\n지난번 모집 글');
  await expect(sheet.getByRole('textbox', { name: /^제목/ })).toHaveValue('코딩 동아리 부원 모집');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert').filter({ hasText: '마감일' })).toBeVisible();
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('status')).toContainText('관심 등록한 3명에게 알림이 가요');
  const [[name, id, input]] = await calls(page) as [string, number, Record<string, unknown>][];
  expect([name, id]).toEqual(['post', 1]);
  expect(input).toMatchObject({ always: true, deadline: null, applyUrl: 'https://forms.gle/last1', summary: null, body: '지난번 소개\n\n지난번 모집 글' });
  expect((input as { title?: string }).title).toBeUndefined();   // 제목은 직접 적었을 때만 보낸다
});

test('운영진: 사진을 넣어 공식 공고를 올리면 같은 사진 올리기를 쓴다', async ({ page }) => {
  await setup(page, { operator: true });
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown>;
    app.uploadClubPhotos = async (id: string, photos: { done?: boolean }[]) => {
      (window as unknown as { calls: unknown[][] }).calls.push(['photos', id, photos.length]);
      for (const photo of photos) photo.done = true;
      return { failed: 0, message: '', retry: true };
    };
  });
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  const sheet = page.getByRole('dialog', { name: '코딩 동아리' });
  await sheet.getByRole('button', { name: '공식 공고 올리기' }).click();
  await sheet.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg5OQEAAA6ABztCJuOAAAAAElFTkSuQmCC', 'base64') });
  await expect(sheet.getByRole('img', { name: '고른 사진 1' })).toBeVisible();
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('status')).toContainText('올렸어요');
  expect((await calls(page)).map((call) => call.slice(0, 2))).toEqual([['post', 1], ['photos', 'club-campus/9400']]);
});

test('운영진의 공식 글: 공식 배지·인스타그램 링크, 모집 중 확인, 모집 마감, 홍보 문구 복사', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await setup(page, { operator: true });
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown>;
    app.clubMeta = new Map([['club-campus/9301', { apply: null, always: true, official: true, clubId: 1, instagram: 'https://www.instagram.com/p/Cabc123/', status: 'open', needsConfirm: true }]]);
  });
  await page.locator('notice-rows-screen a.row', { hasText: '공식 신입부원' }).click();
  const detail = page.locator('notice-detail-screen').first();
  // 인턴 공고처럼 제목 위에 따로 붙이는 표지는 없다.
  await expect(detail.getByText('공식', { exact: true })).toHaveCount(0);
  await expect(detail.getByText('모집 중', { exact: true })).toHaveCount(0);
  await detail.getByRole('button', { name: '모집 중이에요' }).click();
  await expect(detail.getByText('아직 모집 중인가요?')).toHaveCount(0);
  // 인스타그램은 본문 밑 단추가 아니라 제목 옆 ⋯ 메뉴에 있고, 새 창으로 연다.
  await expect(detail.locator('a[href*="instagram.com"]')).toHaveCount(0);
  await page.evaluate(() => { window.open = (url) => { document.body.dataset.opened = String(url); return null; }; });
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await page.getByRole('button', { name: '인스타그램에서 보기' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-opened', 'https://www.instagram.com/p/Cabc123/');
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await page.getByRole('button', { name: '에브리타임 홍보 문구 복사' }).click();
  await expect(page.locator('.toast')).toContainText('복사했어요');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\[코딩 동아리\] 신입 부원을 모집해요[\s\S]*상시 모집/);
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await page.getByRole('button', { name: '모집 마감하기' }).click();
  await page.getByRole('group', { name: /마감/ }).getByRole('button', { name: '마감하기' }).click();
  expect((await calls(page)).map((c) => c[0])).toEqual(['confirm', 'close']);
  await expect(page.locator('.toast')).toContainText('마감했어요');
});

test('일반 사용자의 공식 아닌 글에는 운영진 메뉴가 없다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown>;
    app.clubMeta = new Map([['club-campus/9301', { apply: null, always: false, official: false, clubId: 1, instagram: null, status: 'closing_soon', needsConfirm: false }]]);
  });
  await page.locator('notice-rows-screen a.row', { hasText: '공식 신입부원' }).click();
  const detail = page.locator('notice-detail-screen').first();
  await expect(detail.getByText('제보', { exact: true })).toHaveCount(0);
  await expect(detail.getByText('마감 임박', { exact: true })).toHaveCount(0);
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await expect(page.getByRole('button', { name: '모집 마감하기' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '신고하기' })).toBeVisible();
});

test('이름이 같은 동아리는 한 줄이고 관심 등록한 쪽을 남기며, 끄면 함께 꺼진다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> };
    const base = { name: 'HEVEN', campus: '자과', summary: '', links: [], op_summary: null, op_links: [] };
    app.clubApi.loadClubs = async () => [{ ...base, id: 11, kind: 'central', org: null }, { ...base, id: 12, kind: 'college', org: '기계공학부' }];
    app.clubApi.loadFollows = async () => [12, 11];
  });
  await toDirectory(page);
  const list = page.getByRole('list', { name: '알림 받는 동아리' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByRole('listitem')).toContainText('중앙동아리');
  const sw = list.getByRole('switch', { name: 'HEVEN 알림 받기' });
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  expect((await calls(page)).map((c) => c.join(':')).sort()).toEqual(['unfollow:11', 'unfollow:12']);
});

test('운영진: 사진 올리는 중에 창을 닫아도 올렸다고 알린다', async ({ page }) => {
  await setup(page, { operator: true });
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown>;
    app.uploadClubPhotos = () => new Promise(() => { (window as unknown as { calls: unknown[][] }).calls.push(['photos']); });
  });
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  const sheet = page.getByRole('dialog', { name: '코딩 동아리' });
  await sheet.getByRole('button', { name: '공식 공고 올리기' }).click();
  await sheet.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg5OQEAAA6ABztCJuOAAAAAElFTkSuQmCC', 'base64') });
  await expect(sheet.getByRole('img', { name: '고른 사진 1' })).toBeVisible();
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect.poll(async () => (await calls(page)).length).toBe(2);
  await sheet.getByRole('button', { name: '닫기' }).first().click();
  await expect(page.locator('.toast')).toContainText('글은 올렸어요. 사진은 다 올라가지 않았어요');
});
