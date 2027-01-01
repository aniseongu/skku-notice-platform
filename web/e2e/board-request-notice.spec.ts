import { expect, test, type Page } from '@playwright/test';
import { fastEntryFixture, switchAccount } from './fixtures/fast-entry.mjs';

const title = '요청한 게시판이 추가됐습니다';
const dialog = (page: Page) => page.getByRole('dialog', { name: title });
const entry = '/?api=sample/api/v1';
const panels = '.push-sheet, .install-banner, .update-bar';
const added = (name: string, id = 'same-request-id') => ({
  id, name, status: 'added', source_id: 'skku-notice01', processed_at: new Date().toISOString(),
});

async function mockRequests(page: Page, rows: (owner: string, notice: boolean) => unknown[] | Promise<unknown[]>, onboarded = true) {
  await fastEntryFixture(page, { onboarded });
  const reads: { owner: string; status: string | null; processed: string[] }[] = [];
  await page.route('http://127.0.0.1:54321/rest/v1/shared_board_requests?*', async (route) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,OPTIONS', 'access-control-allow-headers': '*' };
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const query = new URL(request.url()).searchParams;
    const owner = query.get('user_id')?.slice(3) ?? '';
    const status = query.get('status');
    reads.push({ owner, status, processed: query.getAll('processed_at') });
    await route.fulfill({ headers, json: await rows(owner, status === 'eq.added') });
  });
  return reads;
}

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release };
}

function entryPanels(page: Page, pushStatus: 'off' | 'on', update = false) {
  return page.evaluate(async ({ pushStatus, update }) => {
    Object.assign(document.querySelector('notice-app')!, { pushStatus, install: { prompt: async () => undefined } });
    if (update) {
      const { markUpdateReady } = await import('/src/app-update.ts');
      markUpdateReady(() => undefined);
    }
  }, { pushStatus, update });
}

test('an added board is acknowledged once, with focus and entry panel priority', async ({ page }, info) => {
  const initial = hold();
  const reads = await mockRequests(page, async () => { await initial.promise; return [added('장학 게시판')]; });
  try {
    await page.goto(entry);
    await expect.poll(() => reads.length).toBe(1);
    expect(reads[0]).toMatchObject({ owner: 'A', status: 'eq.added', processed: [expect.stringMatching(/^gte\./), expect.stringMatching(/^lte\./)] });
    await entryPanels(page, 'off');
    const origin = page.getByRole('button', { name: /알림함/ }).first();
    await origin.focus();
    await expect(page.locator(panels)).toHaveCount(0);
    initial.release();

    const sheet = dialog(page);
    await expect(sheet.getByText('‘장학 게시판’ 공지를 이제 받습니다')).toBeVisible();
    await expect(sheet).toHaveAccessibleDescription('‘장학 게시판’ 공지를 이제 받습니다');
    const confirm = sheet.getByRole('button', { name: '확인', exact: true });
    await expect(sheet.getByRole('button')).toHaveCount(1);
    // 열면 제목에 포커스가 가고(단추에 굵은 테두리가 바로 생기지 않게), Tab 한 번에 확인 단추다.
    await expect(sheet.getByRole('heading', { name: '요청한 게시판이 추가됐습니다' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(confirm).toBeFocused();
    await expect(page.locator(panels)).toHaveCount(0);
    await expect.poll(async () => {
      const box = await sheet.boundingBox();
      if (!box) return null;
      const viewport = page.viewportSize()!;
      return [Math.round(box.width), Math.round(viewport.width - box.x - box.width), Math.round(viewport.height - box.y - box.height)];
    }).toEqual(info.project.name === 'mobile' ? [page.viewportSize()!.width, 0, 0] : [400, 24, 24]);
    await expect.poll(async () => (await confirm.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await confirm.click();
    await expect(sheet).toHaveCount(0);
    await expect(origin).toBeFocused();
    await expect(page.getByRole('region', { name: '알림 켜기' })).toBeVisible();
    await expect(page.locator('.install-banner')).toHaveCount(0);

    await page.reload();
    await expect.poll(() => reads.length).toBe(2);
    await entryPanels(page, 'off');
    await expect(page.getByRole('region', { name: '알림 켜기' })).toBeVisible();
    await expect(sheet).toHaveCount(0);
  } finally { initial.release(); }
});

test('a late response from the previous account is discarded and seen records stay account-specific', async ({ page }) => {
  const late = hold();
  let lateAnswered = false;
  const reads = await mockRequests(page, async (owner) => {
    if (owner === 'A' && !lateAnswered) { await late.promise; lateAnswered = true; }
    return [added(owner === 'A' ? 'A 계정 게시판' : 'B 계정 게시판')];
  });
  try {
    await page.goto(entry);
    await expect.poll(() => reads.map(({ owner }) => owner)).toEqual(['A']);
    await switchAccount(page, 'B');
    await expect(dialog(page).getByText('‘B 계정 게시판’ 공지를 이제 받습니다')).toBeVisible();
    late.release();
    await expect.poll(() => lateAnswered).toBe(true);
    await expect(dialog(page).getByText('A 계정 게시판', { exact: false })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);

    await switchAccount(page, 'A');
    await expect(dialog(page).getByText('‘A 계정 게시판’ 공지를 이제 받습니다')).toBeVisible();
    await switchAccount(page, null);
    await expect(page.getByRole('button', { name: 'Google로 계속하기', exact: true })).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('platform:board-request-seen:A:same-request-id'))).toBeNull();

    await switchAccount(page, 'A');
    await expect(dialog(page).getByText('‘A 계정 게시판’ 공지를 이제 받습니다')).toBeVisible();
    await page.mouse.click(8, 8);
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => ['A', 'B'].map((owner) => localStorage.getItem(`platform:board-request-seen:${owner}:same-request-id`)))).toEqual(['1', '1']);
  } finally { late.release(); }
});

test('an empty entry check runs once, then returning to the app groups newly added boards before other panels', async ({ page }, info) => {
  let rows: unknown[] = [];
  const reads = await mockRequests(page, () => rows);
  await page.goto(entry);
  await expect.poll(() => reads.length).toBe(1);
  await entryPanels(page, 'off');
  await expect(page.getByRole('region', { name: '알림 켜기' })).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  expect(reads).toHaveLength(1);

  await entryPanels(page, 'on', true);
  const mobile = info.project.name === 'mobile';
  const install = page.getByRole('region', { name: '앱 설치' });
  // 휴대폰은 이미 떠 있는 설치 패널을 치우지 않는다(사라지면 화면이 밀린다). 업데이트 줄은 패널이 닫힌 뒤에 보인다(한 화면 한 질문).
  if (mobile) { await expect(install).toBeVisible(); await expect(page.locator('.update-bar')).toBeHidden(); }
  else await expect(page.locator('.update-bar')).toBeVisible();
  rows = [added('첫 게시판', 'first'), added('둘째 게시판', 'second')];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dialog(page).getByText('‘첫 게시판’ 외 1개 게시판 공지를 이제 받습니다')).toBeVisible();
  await expect(page.locator(panels)).toHaveCount(0);
  await dialog(page).getByRole('button', { name: '확인', exact: true }).click();
  if (mobile) {
    await expect(install).toBeVisible();
    await expect(page.locator('.update-bar')).toBeHidden();
    // 닫은 창의 단추 자리를 곧바로 다시 누르면 겹눌림으로 보고 삼킨다. 사람처럼 잠깐 뒤에 누른다.
    await page.waitForTimeout(700);
    await install.getByRole('button', { name: /나중에|확인했습니다/ }).click();
  } else await expect(install).toHaveCount(0);
  await expect(page.locator('.update-bar')).toBeVisible();
  await page.locator('.update-bar').getByRole('button', { name: '나중에' }).click();
  await expect(page.locator('.update-bar')).toHaveCount(0);
  expect(reads).toHaveLength(2);
});

test('first setup finishes before the notice check starts', async ({ page }) => {
  const reads = await mockRequests(page, () => [added('첫 설정 뒤 게시판')], false);
  await page.goto(entry);
  const setup = page.locator('.onb').first();
  await expect(setup).toBeVisible();
  expect(reads).toHaveLength(0);
  await expect(dialog(page)).toHaveCount(0);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as HTMLElement & { profile: object; onboardingOpen: boolean };
    app.profile = { ...app.profile, programs: [{ college: '경영대학', department: '경영학과' }], year: 3, enrollmentStatus: '재학',
      militaryService: '해당 없음', university3pInternshipSelected: false, university3pInternshipDone: false, onboardedAt: '2026-01-01' };
    app.onboardingOpen = false;
  });
  await expect(dialog(page).getByText('‘첫 설정 뒤 게시판’ 공지를 이제 받습니다')).toBeVisible();
  await expect(setup).toHaveCount(0);
  expect(reads).toHaveLength(1);
});

test('seeing an added board in settings shares the acknowledgement', async ({ page }) => {
  const reads = await mockRequests(page, () => [added('설정에서 확인한 게시판')]);
  await page.goto(`${entry}&view=settings&section=boards`);
  await expect(page.getByText('설정에서 확인한 게시판', { exact: true })).toBeVisible();
  await expect(page.getByText('추가됨', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('platform:board-request-seen:A:same-request-id'))).toBe('1');
  await page.goto(entry);
  await expect.poll(() => reads.filter(({ status }) => status === 'eq.added').length).toBe(2);
  await entryPanels(page, 'off');
  await expect(page.getByRole('region', { name: '알림 켜기' })).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
});

test('a profile that never finishes loading stops holding back the entry panels after a while', async ({ page }) => {
  await mockRequests(page, () => []);
  // 프로필 조회가 끝나지 않는 계정(교차 리뷰 지적: 준비를 기다리는 동안 업데이트 줄·알림 패널이 계속 막혔다).
  const stuck = hold();
  await page.route('http://127.0.0.1:54321/rest/v1/user_profiles?*', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fallback();
    await stuck.promise;
    await route.fallback();
  });
  await page.clock.install();
  try {
    await page.goto(entry);
    await page.clock.runFor(2000);
    await entryPanels(page, 'off');
    await expect(page.getByRole('region', { name: '알림 켜기' })).toHaveCount(0);
    await page.clock.runFor(7000);
    await entryPanels(page, 'off');
    await expect(page.getByRole('region', { name: '알림 켜기' })).toBeVisible();
  } finally { stuck.release(); }
});
