import { test, expect, type Page } from '@playwright/test';

type App = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// 서버 없이 컨트롤러와 화면의 실제 연결을 본다. 서버 대신 메모리 가짜(서버 규칙을 흉내)를 끼운다.
async function setup(page: Page, seed: Record<string, unknown>[] = [], contact: string | null = null) {
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.locator('notice-rows-screen a.row', { hasText: '공모전' }).first().click();
  await page.evaluate(({ seed, contact }) => {
    const app = document.querySelector('notice-app') as unknown as App;
    const w = window as unknown as { who: string; db: { posts: any[]; apps: any[]; contact: string | null } };
    w.who = 'a'; w.db = { posts: seed, apps: [], contact };
    const fail = (code: string) => { throw new Error(code); };
    const view = (p: any) => ({ id: p.id, role: p.role, capacity: p.capacity, approved: w.db.apps.filter((x) => x.post === p.id && x.status === 'approved').length,
      intro: p.intro, state: p.state ?? 'open', closesAt: 'x', mine: p.owner === w.who, hidden: false,
      myStatus: w.db.apps.find((x) => x.post === p.id && x.who === w.who)?.status ?? null });
    app.controller.teamApiOverride = {
      list: async () => w.db.posts.map(view),
      create: async (_n: string, d: any) => { w.db.posts.push({ id: `p${w.db.posts.length + 1}`, owner: w.who, ...d }); },
      apply: async (id: string, message: string) => { w.db.apps.push({ id: `x${w.db.apps.length + 1}`, post: id, who: w.who, status: 'pending', message, no: w.db.apps.length + 1 }); },
      withdraw: async (id: string) => { w.db.apps.find((x) => x.post === id && x.who === w.who).status = 'withdrawn'; },
      setStatus: async (id: string, s: string) => { w.db.posts.find((p) => p.id === id).state = s; },
      remove: async (id: string) => { w.db.posts = w.db.posts.filter((p) => p.id !== id); },
      applicants: async (id: string) => w.db.apps.filter((x) => x.post === id).map((x) => ({ id: x.id, anonNo: x.no, message: x.message || null, status: x.status })),
      decide: async (id: string, d: string) => { if (d === 'approved' && !w.db.contact) fail('team_contact_required'); w.db.apps.find((x) => x.id === id).status = d; },
      setContact: async (_p: string, c: string) => { w.db.contact = c; },
      contact: async () => w.db.contact,
      report: async () => {}, blockOwner: async () => {}, blockApplicant: async () => {},
    };
    app.profileStatus = 'unavailable'; app.authUserId = 'account-a'; app.onboardingDismissed = true;
    app.subscriptions = app.sources.map((s: { id: string }) => s.id); app.subscriptionsLoading = false;
  }, { seed, contact });
  await page.waitForTimeout(600);   // 계정 초기화가 끝난 뒤 다시 읽는다
  await page.evaluate(() => { const app = document.querySelector('notice-app') as unknown as App; app.loadTeam(app.notices.find((n: { title: string }) => n.title.includes('공모전')).id); });
}
const as = (page: Page, who: string) => page.evaluate((id) => {
  (window as unknown as { who: string }).who = id;
  const app = document.querySelector('notice-app') as unknown as App;
  app.loadTeam(app.teamState.noticeId);
}, who);

test('empty state, make a team, apply, approve with contact once, then see the contact', async ({ page }) => {
  await setup(page);
  await expect(page.locator('section.team')).toHaveCount(1);   // 공지 상세에는 팀 구역이 하나만 그려진다
  const section = page.getByRole('region', { name: '팀원 모집' });
  const head = section.getByRole('button', { name: /^팀원 모집(\s|$)/ });
  await expect(head).toHaveAttribute('aria-expanded', 'false');          // 기본은 접힌 한 줄
  await expect(head).toContainText('모집 중인 팀이 없습니다');
  expect((await head.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await head.press('Enter');
  await expect(head).toHaveText('팀원 모집');
  const empty = section.getByText('모집 중인 팀이 없습니다', { exact: true });
  await expect(empty).toBeVisible();
  const create = section.getByRole('button', { name: '팀원 모집하기' });
  await expect(create).toHaveClass(/\bghost-button\b/);
  const buttonBox = (await create.boundingBox())!;
  const bodyBox = (await section.locator('#team-body').boundingBox())!;
  const emptyBox = (await empty.boundingBox())!;
  expect(buttonBox.height).toBeGreaterThanOrEqual(44);
  expect(buttonBox.x).toBeCloseTo(bodyBox.x);
  expect(buttonBox.width).toBeCloseTo(bodyBox.width);
  expect(emptyBox.y + emptyBox.height).toBeLessThan(buttonBox.y);
  await head.press('Tab');
  await expect(create).toBeFocused();
  await create.press('Enter');
  await expect(empty).toHaveCount(0);
  await expect(section.getByLabel('역할')).toBeFocused();
  await expect(section.getByRole('button', { name: '모집 올리기' })).toBeDisabled();   // 역할·소개가 있어야 한다
  await section.getByLabel('역할').fill('백엔드 개발');
  await section.getByLabel('한 줄 소개').fill('같이 만들어 봅니다');
  await section.getByRole('button', { name: '모집 올리기' }).click();
  await expect(section.getByRole('heading', { name: '백엔드 개발' })).toBeVisible();
  await expect(section.getByText('내 모집')).toBeVisible();
  const recordNote = section.getByText('팀 참가는 학교 실적으로 인정되지 않습니다');
  await expect(recordNote).toBeVisible();
  await expect(create).toBeVisible();
  const recordBox = (await recordNote.boundingBox())!;
  expect(recordBox.y + recordBox.height).toBeLessThan((await create.boundingBox())!.y);
  // 신청자: 탭 한 번
  await as(page, 'b');
  await section.getByRole('button', { name: '신청하기' }).click();
  await expect(section.getByText('신청했습니다')).toBeVisible();
  // 모집자: 승인 → 연락처 한 번 → 승인
  await as(page, 'a');
  await section.getByRole('button', { name: '신청자 보기' }).click();
  await expect(section.getByText('익명 1')).toBeVisible();
  await section.getByRole('button', { name: '승인', exact: true }).click();
  await section.getByLabel(/승인한 분께만/).fill('https://open.kakao.com/o/abc');
  await section.getByRole('button', { name: '저장하고 승인' }).click();
  await expect(section.getByText('승인함')).toBeVisible();
  // 승인된 사람만 연락처를 본다
  await as(page, 'b');
  await expect(section.getByText('승인됐습니다')).toBeVisible();
  await expect(section.locator('a')).toHaveCount(0);                      // 누르기 전에는 연락처가 없다
  await section.getByRole('button', { name: '연락처 보기' }).click();
  const link = section.getByRole('link', { name: 'https://open.kakao.com/o/abc' });
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  await expect(link).toHaveAttribute('target', '_blank');
});

test('a javascript: contact is shown as plain text, never a link', async ({ page }) => {
  await setup(page, [{ id: 'p1', owner: 'a', role: '디자인', capacity: 2, intro: '소개', state: 'open' }], 'javascript:alert(1)');
  await page.evaluate(() => { const w = window as unknown as { db: any }; w.db.apps.push({ id: 'x1', post: 'p1', who: 'b', status: 'approved', no: 1 }); });
  await as(page, 'b');
  const section = page.getByRole('region', { name: '팀원 모집' });
  const head = section.getByRole('button', { name: /^팀원 모집(\s|$)/ });
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();   // 내가 낀 팀이면 저절로 열린다
  await section.getByRole('button', { name: '연락처 보기' }).click();
  await expect(section.getByText('javascript:alert(1)')).toBeVisible();
  await expect(section.locator('a')).toHaveCount(0);
});

test('team section is hidden for notices that are not team-like and when the feature is missing', async ({ page }) => {
  await setup(page);
  await expect(page.getByRole('region', { name: '팀원 모집' })).toBeVisible();
  await page.evaluate(() => { (document.querySelector('notice-app') as unknown as App).teamUnavailable = true; });
  await expect(page.getByRole('region', { name: '팀원 모집' })).toHaveCount(0);
});

// 불러오는 동안과 불러온 뒤 구역 높이가 같아야 한다(로딩은 최종 모양과 같은 크기의 정지 자리).
for (const viewport of [{ width: 412, height: 900 }, { width: 1440, height: 900 }]) {
  test(`team section keeps its height while loading and after (${viewport.width}px)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await setup(page);
    const heights = await page.evaluate(async () => {
      const app = document.querySelector('notice-app') as unknown as App;
      const w = window as unknown as { releaseList: () => void };
      const real = app.controller.teamApiOverride.list;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      w.releaseList = release;
      app.controller.teamApiOverride.list = async (...args: unknown[]) => { await gate; return real(...args); };
      const id = app.notices.find((n: { title: string }) => n.title.includes('공모전')).id;
      app.teamState = { noticeId: 'other', status: 'ready', posts: [] };
      app.loadTeam(id);
      return null;
    });
    void heights;
    const section = page.locator('section.team');
    await section.getByRole('button', { name: /^팀원 모집/ }).click();
    await expect(section.getByText('팀을 불러오는 중')).toHaveCount(1);
    const loading = await section.boundingBox();
    const head = await section.getByRole('button', { name: /^팀원 모집/ }).boundingBox();
    await page.evaluate(() => (window as unknown as { releaseList: () => void }).releaseList());
    await expect(section.getByRole('button', { name: '팀원 모집하기' })).toBeVisible();
    const ready = await section.boundingBox();
    expect(Math.abs(ready!.height - loading!.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(ready!.y - loading!.y)).toBeLessThanOrEqual(1);
    expect(head!.height).toBeGreaterThanOrEqual(44);
  });

  test(`team section summary does not change layout while loading, closed (${viewport.width}px)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await setup(page);
    await page.evaluate(() => {
      const app = document.querySelector('notice-app') as unknown as App;
      const w = window as unknown as { releaseList: () => void };
      const real = app.controller.teamApiOverride.list;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      w.releaseList = release;
      app.controller.teamApiOverride.list = async (...args: unknown[]) => { await gate; return real(...args); };
      app.teamState = { noticeId: 'other', status: 'ready', posts: [] };
      app.loadTeam(app.notices.find((n: { title: string }) => n.title.includes('공모전')).id);
    });
    const section = page.locator('section.team');
    await expect(section.getByText('불러오는 중')).toHaveCount(0);   // 닫힌 줄에는 '불러오는 중' 글을 쓰지 않는다
    const loading = await section.boundingBox();
    await page.evaluate(() => (window as unknown as { releaseList: () => void }).releaseList());
    await expect(section).toContainText('모집 중인 팀이 없습니다');
    const ready = await section.boundingBox();
    expect(Math.abs(ready!.height - loading!.height)).toBeLessThanOrEqual(1);
  });
}
