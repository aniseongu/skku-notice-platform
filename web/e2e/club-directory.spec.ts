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
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: { version: 1, id: 'club', summary: null, body: '모집합니다', body_html: '<p>모집합니다</p>', attachments: [] } }));
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.evaluate(({ school, operator, fail }) => {
    const app = document.querySelector('notice-app') as unknown as AppHandle & { calls: unknown[][] };
    const w = window as unknown as { calls: unknown[][] };
    w.calls = [];
    const rec = (name: string, ...args: unknown[]) => { w.calls.push([name, ...args]); };
    const clubs = [
      { id: 1, name: '코딩 동아리', kind: 'central', campus: '자과', org: null, summary: '알고리즘 스터디', links: [{ type: 'instagram', url: 'https://www.instagram.com/coding_club/' }], op_summary: null, op_links: [] },
      { id: 2, name: '독서 학회', kind: 'academic', campus: '인사', org: null, summary: '', links: [], op_summary: '매주 한 권을 읽습니다', op_links: [] },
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
// 설정 › 동아리·학회 › 알림 받을 동아리. 주입한 상태가 남도록 화면을 새로 열지 않고 눌러서 간다.
const toDirectory = async (page: Page) => {
  await page.getByRole('button', { name: '설정', exact: true }).locator('visible=true').click();
  await page.locator('platform-settings-screen').getByRole('link', { name: '동아리·학회 알림과 내 글' }).click();
  await page.locator('platform-settings-screen').getByRole('link', { name: /알림 받을 동아리/ }).click();
  await expect(page).toHaveURL(/section=clubs/);
  await expect(page.getByRole('heading', { name: '알림 받을 동아리' }).locator('visible=true').first()).toBeVisible();
  await expect(directory(page).getByRole('group', { name: '동아리 묶음 선택' })).toBeVisible();
};
const CENTRAL = '중앙 · 자과캠';
const groupHead = (page: Page, label: string) => page.getByRole('button', { name: new RegExp(`^${label} \\d+$`) });
const toGroups = async (page: Page) => {
  const back = page.getByRole('button', { name: /다른 묶음 고르기$/ });
  if (await back.count()) await back.click();
};
const cell = (page: Page, label: string) => directory(page).getByRole('group', { name: '동아리 묶음 선택' }).getByRole('button', { name: label, exact: true });
const openGroup = async (page: Page, label = CENTRAL) => {
  await toGroups(page);
  await cell(page, label).click();
};


test('동아리 고르기: 처음은 묶음 제목만 → 펼치기 → 스위치, 켜도 누른 줄은 그 자리다', async ({ page }) => {
  await setup(page);
  await toDirectory(page);
  await expect(page.getByRole('switch')).toHaveCount(0);   // 고른 곳이 없으면 묶음 칸만 있고 "알림 받는" 묶음도 없다
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(groupHead(page, '알림 받는 동아리')).toHaveCount(0);
  await cell(page, CENTRAL).focus();
  await page.keyboard.press('Enter');   // 키보드로도 들어간다
  const back = page.getByRole('button', { name: /다른 묶음 고르기$/ });
  await expect(back).toBeVisible();
  const item = page.getByRole('list', { name: CENTRAL }).getByRole('listitem');
  await expect(item).toContainText('모집 중');
  await expect(item).toContainText('알고리즘 스터디');
  await expect(item).not.toContainText('중앙동아리');   // 분류·캠퍼스는 묶음 제목에만
  const sw = item.getByRole('switch', { name: '코딩 동아리 알림 받기' });
  await expect(sw).toHaveText('');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  const top = (await sw.boundingBox())!.y;
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect.poll(async () => Math.abs((await sw.boundingBox())!.y - top)).toBeLessThan(1);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  expect(await calls(page)).toEqual([['follow', 1], ['unfollow', 1]]);
  for (const width of [360, 412]) {
    if (page.viewportSize()!.width >= 720) break;
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    for (const target of [back, sw, item.getByRole('button')]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  // 검색하면 접혀 있던 묶음의 결과도 바로 보이고 빈 묶음은 숨는다.
  await page.getByRole('searchbox', { name: '동아리 검색' }).first().fill('독서');
  await expect(page.getByRole('switch', { name: '독서 학회 알림 받기' })).toBeVisible();
  await expect(page.getByRole('list', { name: CENTRAL })).toHaveCount(0);
  await page.getByRole('searchbox', { name: '동아리 검색' }).first().fill('없는 이름');
  await expect(page.getByText(/에 맞는 동아리가 없습니다/)).toBeVisible();
});

test('알림 받는 동아리는 처음부터 펼쳐 있고, 끈 줄은 남아 되돌리며, 아래에서 켜면 바로 위에 더해진다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> };
    app.clubApi.loadFollows = async () => [1];
  });
  await toDirectory(page);
  const mine = page.getByRole('list', { name: '알림 받는 동아리' });
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await expect(mine).toContainText('알고리즘 스터디');
  await expect(mine).not.toContainText('중앙동아리');   // 소개가 있으면 분류를 반복하지 않는다
  const sw = mine.getByRole('switch', { name: '코딩 동아리 알림 받기' });
  await sw.click();
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText(/0$/);
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await sw.click();
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText(/1$/);
  await openGroup(page, '학회');
  await page.getByRole('list', { name: '학회' }).getByRole('switch').click();
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText(/2$/);
  await expect(mine.getByRole('listitem')).toHaveCount(2);
  await groupHead(page, '알림 받는 동아리').click();
  await groupHead(page, '알림 받는 동아리').click();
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
  await expect(page.locator('.toast')).toContainText('알림은 동아리 100곳까지 받을 수 있습니다. 다른 동아리를 꺼 주세요');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
});

test('운영진 신청: 상세 → 운영진입니다 → 메시지 → 신청 → 신청했습니다', async ({ page }) => {
  await setup(page);
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  const sheet = page.getByRole('dialog', { name: '코딩 동아리' });
  await expect(sheet.getByRole('link', { name: '인스타그램' })).toHaveAttribute('href', 'https://www.instagram.com/coding_club/');
  await expect(sheet.getByRole('button', { name: /코딩동아리\] 공식/ })).toBeVisible();   // 모집 글 목록
  await expect(sheet.getByRole('heading', { name: '운영진' })).toHaveCount(0);
  await sheet.getByRole('button', { name: '이 동아리 운영진 신청하기' }).click();
  await sheet.getByRole('button', { name: '신청하기' }).click();
  await expect(sheet.getByRole('alert')).toContainText('한 줄');
  await sheet.getByLabel('운영진 확인 메시지').fill('이번 학기 회장입니다');
  await sheet.getByRole('button', { name: '신청하기' }).click();
  await expect(sheet.getByRole('status')).toContainText('신청했습니다');
  expect(await calls(page)).toEqual([['request', 1, '이번 학기 회장입니다']]);
});

test('운영진: 지난 공고 불러오기 → 올리기 → 알림 받을 인원', async ({ page }) => {
  await setup(page, { operator: true });
  await toDirectory(page);
  await openGroup(page);
  await page.getByRole('button', { name: /코딩 동아리/ }).first().click();
  const sheet = page.getByRole('dialog', { name: '코딩 동아리' });
  await expect(sheet.getByRole('button', { name: '이 동아리 운영진 신청하기' })).toHaveCount(0);
  await sheet.getByRole('button', { name: '공식 공고 올리기' }).click();
  await sheet.getByRole('button', { name: '지난 공고 불러오기' }).click();
  await expect(sheet.getByLabel('지원 링크 (선택)')).toHaveValue('https://forms.gle/last1');
  await expect(sheet.getByRole('textbox', { name: /^본문/ })).toHaveValue('지난번 소개\n\n지난번 모집 글');
  await expect(sheet.getByRole('textbox', { name: /^제목/ })).toHaveValue('코딩 동아리 부원 모집');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert').filter({ hasText: '마감일' })).toBeVisible();
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('status')).toContainText('관심 등록한 3명에게 알림이 갑니다');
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
  await expect(sheet.getByRole('status')).toContainText('올렸습니다');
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
  await detail.getByRole('button', { name: '계속 모집' }).click();
  await expect(detail.getByText('아직 모집 중인가요?')).toHaveCount(0);
  // 인스타그램은 본문 밑 단추가 아니라 제목 옆 ⋯ 메뉴에 있고, 새 창으로 연다.
  await expect(detail.locator('a[href*="instagram.com"]')).toHaveCount(0);
  await page.evaluate(() => { window.open = (url) => { document.body.dataset.opened = String(url); return null; }; });
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await page.getByRole('button', { name: '인스타그램에서 보기' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-opened', 'https://www.instagram.com/p/Cabc123/');
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await page.getByRole('button', { name: '에브리타임 홍보 문구 복사' }).click();
  await expect(page.locator('.toast')).toContainText('복사했습니다');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\[코딩 동아리\] 신입 부원을 모집합니다[\s\S]*상시 모집/);
  await detail.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await page.getByRole('button', { name: '모집 마감하기' }).click();
  await page.getByRole('group', { name: /마감/ }).getByRole('button', { name: '마감하기' }).click();
  expect((await calls(page)).map((c) => c[0])).toEqual(['confirm', 'close']);
  await expect(page.locator('.toast')).toContainText('마감했습니다');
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
  await expect(page.locator('.toast')).toContainText('글은 올렸습니다. 사진은 다 올라가지 않았습니다');
});

// 여러 곳이 있는 목록: 중앙(자과) 3곳, 단과대 3곳(학과 둘), 학회 1곳.
const club = (id: number, name: string, kind: string, org: string | null = null, campus: string | null = null) =>
  ({ id, name, kind, campus, org, summary: '', links: [], op_summary: null, op_links: [] });
const MANY = [club(11, '가람', 'central', null, '자과'), club(12, '누리', 'central', null, '자과'), club(13, '검도부', 'central', null, '자과'),
  club(21, '철학 모임', 'college', '철학과'), club(22, '기계 모임', 'college', '기계공학부'), club(23, '사색', 'college', '철학과'), club(31, '독서 학회', 'academic')];
const seed = async (page: Page, clubs: unknown[] = MANY, follows: number[] = []) => {
  await setup(page);
  await page.evaluate(({ clubs, follows }) => {
    const api = (document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> }).clubApi;
    api.loadClubs = async () => clubs; api.loadFollows = async () => follows;
  }, { clubs, follows });
  await toDirectory(page);
};
const directory = (page: Page) => page.locator('.club-directory');
const toggle = (page: Page, list: string, name: string) => page.getByRole('list', { name: list }).getByRole('switch', { name: `${name} 알림 받기` });
/** 누른 뒤 여러 화면 갱신 동안 그 스위치의 화면 위치가 가장 많이 벗어난 값. */
const movement = (target: ReturnType<typeof toggle>) => target.evaluate(async (el: HTMLElement) => {
  const top = el.getBoundingClientRect().top; let worst = 0;
  el.click();
  for (let i = 0; i < 12; i++) { await new Promise((r) => requestAnimationFrame(r)); worst = Math.max(worst, Math.abs(el.getBoundingClientRect().top - top)); }
  return worst;
});

test('상세 창에서 뒤로 가면 창만 닫히고 들어간 묶음과 스크롤이 그대로다', async ({ page }) => {
  const clubs = Array.from({ length: 40 }, (_, i) => club(100 + i, `모임 ${String(i).padStart(2, '0')}`, 'central', null, '자과'));
  await seed(page, clubs);
  await openGroup(page);
  const row = page.getByRole('list', { name: CENTRAL }).getByRole('button', { name: /^모임 20/ });
  await row.scrollIntoViewIfNeeded();
  const before = (await row.boundingBox())!.y;
  await row.click();
  await expect(page.getByRole('dialog', { name: '모임 20' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/section=clubs/);
  await expect(page.getByRole('list', { name: CENTRAL })).toBeVisible();
  expect((await row.boundingBox())!.y).toBeCloseTo(before, 0);
  // 닫기 단추로 닫아도 기록이 남지 않아 다음 뒤로 가기는 설정 앞 쪽으로 간다.
  await row.click();
  await page.getByRole('dialog').getByRole('button', { name: '닫기' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goBack();
  await expect(cell(page, CENTRAL)).toBeVisible();   // 묶음에서는 묶음 고르기로 먼저
  await page.goBack();
  await expect(page).not.toHaveURL(/section=clubs/);
});

test('켜면 위 묶음에 바로 들어가고 누른 줄은 0px 움직인다', async ({ page }) => {
  await seed(page);
  await openGroup(page);
  expect(await movement(toggle(page, CENTRAL, '누리'))).toBeLessThan(1);   // 0곳 → 1곳, 맨 위
  const mine = page.getByRole('list', { name: '알림 받는 동아리' });
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText('알림 받는 동아리 1');
  expect(await movement(toggle(page, CENTRAL, '가람'))).toBeLessThan(1);
  await expect(mine.getByRole('switch').first()).toHaveAttribute('aria-label', '가람 알림 받기');   // 이름 순
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText('알림 받는 동아리 2');
  // 위에서 끈 줄은 남아 되돌릴 수 있고 수는 켜진 수다.
  expect(await movement(toggle(page, '알림 받는 동아리', '가람'))).toBeLessThan(1);
  await expect(mine.getByRole('listitem')).toHaveCount(2);
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText('알림 받는 동아리 1');
  await groupHead(page, '알림 받는 동아리').click();
  await openGroup(page, '학회');
  expect(await movement(toggle(page, '학회', '독서 학회'))).toBeLessThan(1);   // 접힌 상태
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText('알림 받는 동아리 2');
});

test('화면을 나갔다 오면 검색어를 비우고, 상세 창을 닫으면 남긴다. 지우기는 늘 보인다', async ({ page }) => {
  await seed(page);
  const box = page.getByRole('searchbox', { name: '동아리 검색' });
  await box.fill('검도 부');   // 띄어 써도 찾는다
  await directory(page).getByRole('button', { name: /^검도부/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '닫기' }).click();
  await expect(box).toHaveValue('검도 부');
  await box.blur();
  await expect(directory(page).getByRole('button', { name: '검색어 지우기' })).toBeVisible();
  await directory(page).getByRole('button', { name: '검색어 지우기' }).click();
  await expect(box).toHaveValue('');
  await box.fill('검도');
  await page.goBack();
  await page.locator('platform-settings-screen').getByRole('link', { name: /^(고른 동아리 알림|알림 받을 동아리)/ }).click();
  await expect(box).toHaveValue('');
});

test('단과대 동아리는 소속을 소제목으로 한 번만 적는다', async ({ page }) => {
  await seed(page);
  await openGroup(page, '문과대학');
  await expect(directory(page).getByRole('heading', { name: '철학과' })).toHaveCount(1);
  await expect(directory(page).getByText('철학과')).toHaveCount(1);
  await expect(page.getByRole('list', { name: '철학과' }).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('searchbox', { name: '동아리 검색' }).fill('사색');
  await expect(directory(page).getByRole('button', { name: /^사색/ })).toContainText('철학과');
});

test('이 기기 알림이 꺼져 있으면 켤 때 알려 주고 위 묶음 제목 아래에서 바로 켠다', async ({ page }) => {
  await seed(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown>;
    app.enablePush = async () => { app.pushStatus = 'on'; };
    app.pushStatus = 'off';
  });
  const line = directory(page).getByRole('status').filter({ hasText: '꺼짐' });
  await expect(line).toHaveCount(0);   // 켠 곳이 없으면 말하지 않는다
  await openGroup(page);
  await toggle(page, CENTRAL, '누리').click();
  await expect(page.locator('.toast').filter({ hasText: '이 기기 알림 꺼짐' })).toBeVisible();
  await expect(line).toHaveCount(1);
  // 떠 있는 막대가 아니라 '알림 받는 동아리' 제목과 그 목록 사이에 있다.
  // 묶음 제목은 스크롤하면 위에 붙어 있으므로 맨 위에서 잰다.
  await page.evaluate(() => { document.scrollingElement!.scrollTop = 0; document.querySelectorAll('.list-pane').forEach((el) => { el.scrollTop = 0; }); });
  const [head, at, list] = await Promise.all([groupHead(page, '알림 받는 동아리').boundingBox(), line.boundingBox(), page.getByRole('list', { name: '알림 받는 동아리' }).boundingBox()]);
  expect(at!.y).toBeGreaterThanOrEqual(head!.y + head!.height - 1);
  expect(at!.y + at!.height).toBeLessThanOrEqual(list!.y + 1);
  expect(await line.evaluate((el) => getComputedStyle(el).position)).toBe('static');
  await line.getByRole('button', { name: '알림 켜기' }).evaluate((el: HTMLElement) => el.click());
  await expect(line).toHaveCount(0);
});

test('목록 맨 끝에서 켜기가 실패해도 누른 줄은 0px 움직인다', async ({ page }) => {
  const clubs = Array.from({ length: 30 }, (_, i) => club(100 + i, `모임 ${String(i).padStart(2, '0')}`, 'central', null, '자과'));
  await seed(page, clubs);
  await page.evaluate(() => {
    const api = (document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> }).clubApi;
    api.follow = () => new Promise((_, reject) => setTimeout(() => reject(new Error('x')), 60));
  });
  await openGroup(page);
  await page.getByRole('list', { name: CENTRAL }).getByRole('listitem').last().evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await page.mouse.move(200, 300); await page.mouse.wheel(0, 2000); await page.waitForTimeout(400);
  const target = toggle(page, CENTRAL, '모임 29');
  expect(await target.evaluate(async (el: HTMLElement) => {
    const top = el.getBoundingClientRect().top; el.click();
    await new Promise((r) => setTimeout(r, 500));
    return Math.abs(el.getBoundingClientRect().top - top);
  })).toBeLessThan(1);
});

test('이름이 같아 합친 줄: 한 번호만 해제에 실패하면 켜진 채로 알리고, 설정 줄도 한 곳으로 센다', async ({ page }) => {
  const twins = [club(1, '검도부', 'central', null, '자과'), club(2, '검도부', 'college', '체육학과')];
  await setup(page);
  await page.evaluate((clubs) => {
    const api = (document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> }).clubApi;
    api.loadClubs = async () => clubs; api.loadFollows = async () => [1, 2]; api.loadFollowNames = async () => ['검도부', '검도부'];
    api.unfollow = async (_u: string, id: number) => { if (id === 2) throw new Error('x'); };
  }, twins);
  await page.getByRole('button', { name: '설정', exact: true }).locator('visible=true').click();
  await page.locator('platform-settings-screen').getByRole('link', { name: '동아리·학회 알림과 내 글' }).click();
  const row = page.locator('platform-settings-screen').getByRole('link', { name: /알림 받을 동아리/ });
  await expect(row).toContainText('1곳');
  await row.click();
  const sw = toggle(page, '알림 받는 동아리', '검도부');
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await sw.click();
  await expect(page.locator('.toast').filter({ hasText: '다시 시도해 주세요' })).toBeVisible();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText('알림 받는 동아리 1');
  await page.evaluate(() => { (document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> }).clubApi.unfollow = async () => {}; });
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
});

test('상세 창 기록: 닫기를 두 번 불러도 한 칸, 닫자마자 다시 열기, 앞으로 가기, 새로고침', async ({ page }) => {
  await seed(page);
  await openGroup(page);
  const open = () => page.getByRole('list', { name: CENTRAL }).getByRole('button', { name: /^누리/ }).click();
  const dialog = page.getByRole('dialog', { name: '누리' });
  const app = (run: string) => page.evaluate(`{ const app = document.querySelector('notice-app'); ${run} }`);
  await open(); await expect(dialog).toBeVisible();
  await app('app.closeClubDetail(); app.closeClubDetail();');
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/section=clubs/);
  await open();
  await app('app.closeClubDetail(); app.openClubDetail(12);');
  await page.waitForTimeout(300);
  await expect(dialog).toBeVisible();
  await page.goBack(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/section=clubs/);
  await page.goForward(); await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => history.scrollRestoration)).toBe('manual');
  await page.goBack(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.scrollRestoration)).toBe('auto');
  await open(); await expect(dialog).toBeVisible();
  await page.reload();
  await expect.poll(() => page.evaluate(() => [history.state?.clubDetail ?? null, history.scrollRestoration])).toEqual([null, 'auto']);
});

test('공지가 오기 전에 열어도 모집 중 표시가 뒤따라 채워진다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { notices: unknown[]; clubApi: Record<string, unknown> };
    const keep = app.notices;
    app.clubApi.loadOpen = async (ids: string[]) => new Map(ids.includes('club-campus/9301') ? [[1, [{ noticeId: 'club-campus/9301', status: 'open' }]]] : []);
    app.notices = [];
    (window as unknown as { restore: () => void }).restore = () => { app.notices = keep; };
  });
  await toDirectory(page);
  await openGroup(page);
  await expect(directory(page).getByText('모집 중')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { restore: () => void }).restore());
  await expect(directory(page).getByText('모집 중')).toBeVisible();
});

test('상세 창: 스위치 상자에 겹선이 없고 PC에서는 가운데에 뜬다', async ({ page }, info) => {
  await seed(page);
  await openGroup(page);
  await page.getByRole('list', { name: CENTRAL }).getByRole('button', { name: /^누리/ }).click();
  const dialog = page.getByRole('dialog', { name: '누리' });
  await expect(dialog.getByRole('switch')).toHaveCSS('border-top-width', '0px');
  if (info.project.name === 'desktop') {
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    const box = (await dialog.boundingBox())!, view = page.viewportSize()!;
    expect(Math.abs(box.x + box.width / 2 - view.width / 2)).toBeLessThan(2);
    expect(Math.abs(box.y + box.height / 2 - view.height / 2)).toBeLessThan(2);
  }
});

test('PC는 줄에 올리면 스위치까지 한 줄로 칠하고, 운영진 신청은 단추 모양이다', async ({ page }, info) => {
  await seed(page);
  await openGroup(page);
  const item = page.getByRole('list', { name: CENTRAL }).getByRole('listitem').first();
  if (info.project.name === 'desktop') {
    await item.getByRole('button').first().hover();
    await expect(item).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  await item.getByRole('button').first().click();
  await expect(page.getByRole('dialog').getByRole('button', { name: '이 동아리 운영진 신청하기' })).toHaveClass(/ghost-button/);
});

test('키보드 Space로 켜고 꺼도 초점이 스위치에 남고, 저장 중에는 한 번만 보낸다', async ({ page }) => {
  await seed(page);
  await page.evaluate(() => {
    const api = (document.querySelector('notice-app') as unknown as { clubApi: Record<string, unknown> }).clubApi;
    const w = window as unknown as { sent: number }; w.sent = 0;
    api.follow = () => { w.sent += 1; return new Promise<void>((done) => setTimeout(done, 200)); };
  });
  await openGroup(page);
  const sw = toggle(page, CENTRAL, '누리');
  await sw.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Space');
  await expect(sw).toBeFocused();
  await expect(sw).toHaveAttribute('aria-disabled', 'true');
  await expect(sw).not.toHaveAttribute('aria-disabled', 'true');
  expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(1);
  await expect(sw).toBeFocused();
  // 상세 창의 스위치도 같다.
  await page.getByRole('list', { name: CENTRAL }).getByRole('button', { name: /^가람/ }).click();
  const inSheet = page.getByRole('dialog').getByRole('switch');
  await inSheet.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Space');
  await expect(inSheet).toBeFocused();
  await expect(inSheet).not.toHaveAttribute('aria-disabled', 'true');
  expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(2);
});

test('Shift+Tab으로 거슬러 가도 초점 줄이 붙은 제목 밑에 가리지 않는다', async ({ page }) => {
  const clubs = Array.from({ length: 30 }, (_, i) => club(100 + i, `모임 ${String(i).padStart(2, '0')}`, 'central', null, '자과'));
  await seed(page, clubs, clubs.slice(0, 15).map((item) => item.id));
  await openGroup(page);
  await toggle(page, CENTRAL, '모임 29').focus();
  let hidden = 0;
  for (let i = 0; i < 90; i++) {
    await page.keyboard.press('Shift+Tab');
    hidden += await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      if (!el.closest('.club-directory li')) return 0;
      const box = el.getBoundingClientRect(), over = document.elementFromPoint(box.left + box.width / 2, box.top + 2);
      return over && el.contains(over) ? 0 : 1;
    });
  }
  expect(hidden).toBe(0);
});

test('합친 줄에서 목록을 공지보다 먼저 읽어도 모집 글이 보이는 줄에 붙는다', async ({ page }) => {
  await setup(page);
  await page.evaluate((clubs) => {
    const app = document.querySelector('notice-app') as unknown as { notices: unknown[]; clubApi: Record<string, unknown> };
    const keep = app.notices;
    app.clubApi.loadClubs = async () => clubs; app.clubApi.loadFollows = async () => [];
    app.clubApi.loadOpen = async (ids: string[]) => new Map(ids.includes('club-campus/9301') ? [[1, [{ noticeId: 'club-campus/9301', status: 'open' }]]] : []);
    app.notices = [];
    (window as unknown as { restore: () => void }).restore = () => { app.notices = keep; };
  }, [club(1, '검도부', 'college', '체육학과'), club(2, '검도부', 'central', null, '자과')]);
  await toDirectory(page);
  await openGroup(page);
  await expect(directory(page).getByRole('button', { name: /^검도부/ })).toBeVisible();
  await page.evaluate(() => (window as unknown as { restore: () => void }).restore());
  await expect(directory(page).getByText('모집 중')).toBeVisible();
});

test('다른 기기에서 켠 곳은 열려 있는 동안 위에 끼어들지 않고, 개수는 바로 맞춘다', async ({ page }) => {
  await seed(page, MANY, [11]);
  await openGroup(page);
  const row = toggle(page, CENTRAL, '검도부');
  const before = (await row.boundingBox())!.y;
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { clubDir: { follows: Set<number> } };
    app.clubDir = { ...app.clubDir, follows: new Set([11, 13]) };
  });
  await expect(row).toHaveAttribute('aria-checked', 'true');
  await expect(groupHead(page, '알림 받는 동아리')).toHaveText('알림 받는 동아리 2');
  await expect(page.getByRole('list', { name: '알림 받는 동아리' }).getByRole('listitem')).toHaveCount(1);
  expect(Math.abs((await row.boundingBox())!.y - before)).toBeLessThan(1);
});

test('창을 연 채 계정이 바뀌고 공지 링크가 기다리면, 창의 기록을 다 걷은 뒤에 공지를 연다', async ({ page }) => {
  await seed(page);
  await openGroup(page);
  await page.getByRole('list', { name: CENTRAL }).getByRole('button', { name: /^누리/ }).click();
  await expect(page.getByRole('dialog', { name: '누리' })).toBeVisible();
  // 계정 전환이 하는 순서 그대로: 창의 기록을 걷고, 이어서 기다리던 공지 링크를 처리한다.
  // 뒤로 가기가 끝나기 전에 링크를 써 버리면, 도착하며 화면이 주소(설정)로 되돌아가 링크를 잃는다.
  expect(await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as { controller: unknown }).controller as { clubSheet: { close(): void }; clubDir: Record<string, unknown>; view: string; deepId: string | null; resumeDeepLink(): void };
    app.clubSheet.close(); app.clubDir = { ...app.clubDir, detailId: null };
    app.view = 'all'; app.deepId = 'club-campus/9301'; app.resumeDeepLink();
    return app.deepId;
  })).toBe('club-campus/9301');
  await expect.poll(() => page.evaluate(() => [history.state?.clubDetail ?? null, history.scrollRestoration])).toEqual([null, 'auto']);
  // 설정을 나가면 남겨 둔 링크를 연다.
  await page.evaluate(() => { (document.querySelector('notice-app') as unknown as { controller: { closeSettings(): void } }).controller.closeSettings(); });
  await page.waitForTimeout(300);
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { resumeDeepLink(): void }).resumeDeepLink());
  await expect.poll(() => page.evaluate(() => (document.querySelector('notice-app') as unknown as { deepId: string | null }).deepId)).toBe(null);
});

test('묶음 안에서 뒤로 가면 묶음 고르기가 먼저고, 설정 단추와 X는 한 번에 나간다', async ({ page }) => {
  await seed(page);
  const grid = directory(page).getByRole('group', { name: '동아리 묶음 선택' });
  await expect(grid.getByRole('button')).toHaveText(['중앙 · 자과캠', '문과대학', '공과대학', '학회']);
  for (const button of await grid.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const inGroup = page.getByRole('list', { name: CENTRAL });
  const leftToGrid = async () => { await expect(grid).toBeVisible(); await expect(inGroup).toHaveCount(0); await expect(page).toHaveURL(/section=clubs/); };
  await openGroup(page); await page.goBack(); await leftToGrid();
  await page.goForward(); await expect(inGroup).toBeVisible();
  await page.getByRole('button', { name: /다른 묶음 고르기$/ }).click(); await leftToGrid();
  // 상단의 "설정으로 돌아가기"(휴대폰)도 묶음 고르기가 먼저다.
  const header = page.getByRole('button', { name: '설정으로 돌아가기' }).locator('visible=true');
  if (await header.count()) { await openGroup(page); await header.click(); await leftToGrid(); }
  // 묶음 안의 상세 창: 뒤로 가기는 창, 그다음 묶음.
  await openGroup(page);
  await inGroup.getByRole('button', { name: /^누리/ }).click();
  await page.goBack(); await expect(page.getByRole('dialog')).toHaveCount(0); await expect(inGroup).toBeVisible();
  await page.goBack(); await leftToGrid();
  // 뒤로 한 번이면 고르기 앞 쪽이고, 다시 들어오면 묶음 고르기부터다.
  await page.goBack(); await expect(page).not.toHaveURL(/section=clubs/);
  await page.locator('platform-settings-screen').getByRole('link', { name: /^(고른 동아리 알림|알림 받을 동아리)/ }).click();
  await leftToGrid();
  await openGroup(page);
  const settings = page.getByRole('button', { name: '설정', exact: true }).locator('visible=true');   // PC의 왼쪽 메뉴
  if (await settings.count()) await settings.first().click();
  else {   // 묶음 → 묶음 고르기 → 동아리·학회 → 설정 첫 쪽
    await header.click(); await leftToGrid();
    await header.click(); await expect(page).toHaveURL(/section=club$/);
    await header.click();
  }
  await expect(page).toHaveURL(/view=settings$/);
});
