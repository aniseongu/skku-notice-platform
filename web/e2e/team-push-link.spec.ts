import { test, expect, type Page } from '@playwright/test';

type App = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// 팀원 모집 알림(?notice=<id>&focus=team)으로 들어오면 공지를 열고 팀원 모집 구역이 펼쳐져 보인다.
// 서버 없이 컨트롤러와 화면의 실제 연결을 본다(team.spec.ts와 같은 가짜 팀 API).
async function setup(page: Page) {
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.locator('notice-rows-screen a.row', { hasText: '공모전' }).first().click();
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as App;
    const w = window as unknown as { lists: number };
    w.lists = 0;
    app.controller.teamApiOverride = {
      list: async () => { w.lists++; return [{ id: 'p1', role: '디자이너', capacity: 3, approved: 0, intro: '같이 합니다', state: 'open', closesAt: 'x', mine: false, hidden: false, myStatus: null }]; },
      create: async () => {}, apply: async () => {}, withdraw: async () => {}, setStatus: async () => {}, remove: async () => {},
      applicants: async () => [], decide: async () => {}, setContact: async () => {}, contact: async () => null,
      report: async () => {}, blockOwner: async () => {}, blockApplicant: async () => {},
    };
    app.profileStatus = 'unavailable'; app.authUserId = 'account-a'; app.onboardingDismissed = true;
    app.subscriptions = app.sources.map((s: { id: string }) => s.id); app.subscriptionsLoading = false;
  });
  await page.waitForTimeout(600);
}
const head = (page: Page) => page.getByRole('region', { name: '팀원 모집' }).getByRole('button', { name: /^팀원 모집(\s|$)/ });
const enter = (page: Page, focus: string | null) => page.evaluate((f) => {
  const app = (document.querySelector('notice-app') as unknown as { controller: App }).controller;
  const id = app.notices.find((n: { title: string }) => n.title.includes('공모전')).id;
  app.deepId = id; app.deepFocus = f; app.resumeDeepLink();
}, focus);

test('focus=team opens the already shown notice with the team section expanded and in view, reading the teams again', async ({ page }) => {
  await setup(page);
  await expect(head(page)).toHaveAttribute('aria-expanded', 'false');
  const before = await page.evaluate(() => (window as unknown as { lists: number }).lists);
  await enter(page, 'team');
  await expect(head(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(head(page)).toBeInViewport();
  await expect.poll(() => page.evaluate(() => (window as unknown as { lists: number }).lists)).toBeGreaterThan(before);
});

test('a second team notification opens the section again after the user closed it', async ({ page }) => {
  await setup(page);
  await enter(page, 'team');
  await expect(head(page)).toHaveAttribute('aria-expanded', 'true');
  await head(page).click();
  await expect(head(page)).toHaveAttribute('aria-expanded', 'false');
  await enter(page, 'team');
  await expect(head(page)).toHaveAttribute('aria-expanded', 'true');
});

test('an unknown focus value leaves the team section closed, and focus=questions does not open it', async ({ page }) => {
  await setup(page);
  await enter(page, 'something');
  await expect(head(page)).toHaveAttribute('aria-expanded', 'false');
  await enter(page, 'questions');
  await expect(head(page)).toHaveAttribute('aria-expanded', 'false');
});

test('re-entering with focus=team waits for the teams to be read again before expanding', async ({ page }) => {
  await setup(page);
  await expect(head(page)).toHaveAttribute('aria-expanded', 'false');
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as { controller: App }).controller;
    const api = app.teamApiOverride;
    const w = window as unknown as { releaseList: () => void; held: number };
    w.held = 0;
    const gateP = new Promise<void>((resolve) => { w.releaseList = resolve; });
    const original = api.list;
    api.list = async (...args: unknown[]) => { w.held++; await gateP; return original(...args); };
  });
  await enter(page, 'team');
  await expect.poll(() => page.evaluate(() => (window as unknown as { held: number }).held)).toBeGreaterThan(0);
  await page.waitForTimeout(400);
  await expect(head(page), '다시 읽는 동안에는 펼치지 않는다').toHaveAttribute('aria-expanded', 'false');
  expect(await page.evaluate(() => (document.querySelector('notice-app') as unknown as { controller: App }).controller.focusTeamId), '읽기가 끝나기 전에는 소비하지 않는다').not.toBeNull();
  await page.evaluate(() => (window as unknown as { releaseList: () => void }).releaseList());
  await expect(head(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(head(page)).toBeInViewport();
});
