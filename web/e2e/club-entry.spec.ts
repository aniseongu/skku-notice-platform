import { expect, test, type Page } from '@playwright/test';

// 동아리·학회 탭 진입: 구독과 상관없이 보이고, 직접 들어온 첫 방문에 알림을 한 번 묻고, 올리는 길을 보인다.
// 로그인과 구독 저장은 가짜 Supabase(mock-admin) 요청을 가로채 실제 코드 경로로 돌린다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
const session = (id: string) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2027-02-01T00:00:00Z' },   // 약관 안내(policy-notice.spec)가 뜨지 않는 새 계정
});
const SOURCES = [
  { id: 'club-campus', name: '동아리·학회', url: 'https://skku-notice-platform.pages.dev/?club=campus', club: true },
  { id: 'club-federation', name: '외부 연합 동아리', url: 'https://skku-notice-platform.pages.dev/?club=federation', club: true },
];
const post = (n: number, source = 'club-campus', category = '중앙동아리') => ({
  id: `${source}/${n}`, article_no: String(n), title: `[시험동아리 ${n}] 신입부원 모집`, category, deadline: '2099-12-31T14:59:00+00:00', source_id: source,
  url: `https://blog.naver.com/club${n}/${n}`, posted_on: '2026-12-20', pinned: false, first_seen: '2026-12-20T09:00:00+09:00',
});
const SCHOOL = ['skku-notice01', 'cse-notice'];

interface Options { posts?: number; subscribed?: boolean; notify?: boolean; saveFails?: boolean; subsFail?: boolean }
interface Server { writes: string[]; mine: number }

async function open(page: Page, user: string, options: Options = {}, path = '/?api=sample/api/v1'): Promise<Server> {
  const server: Server = { writes: [], mine: 0 };
  let subscriptions = [...SCHOOL, ...(options.subscribed === false ? [] : ['club-campus'])];
  let notify = options.notify ?? false;
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES);
    data.notices.push(...Array.from({ length: options.posts ?? 3 }, (_, i) => post(9100 + i)), post(9900, 'club-federation', '연합 동아리'));
    await route.fulfill({ response: res, json: data });
  });
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/rest/v1/user_source_subscriptions')) {
      if (method === 'GET') {
        if (options.subsFail) return json({ message: 'boom' }, 500);
        return json(url.searchParams.get('select')?.includes('notifications_enabled')
          ? subscriptions.filter((id) => id.startsWith('club-')).map((id) => ({ source_id: id, notifications_enabled: notify }))
          : subscriptions.map((id) => ({ source_id: id })));
      }
      server.writes.push(`${method} ${route.request().postData()}`);
      if (options.saveFails) return json({ message: 'boom' }, 500);
      if (method === 'POST') subscriptions = [...new Set([...subscriptions, 'club-campus'])];
      if (method === 'PATCH') notify = !!(route.request().postDataJSON() as { notifications_enabled: boolean }).notifications_enabled;
      return json(null);
    }
    // 프로필 표가 없다고 답하면 첫 설정을 띄우지 않는다.
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    if (url.pathname.endsWith('/rest/v1/rpc/club_my_submission_ids')) { server.mine++; return json(['club-campus/9100']); }
    return json(url.pathname.includes('/rpc/') ? null : []);
  });
  await page.addInitScript(([key, value]) => {
    Reflect.deleteProperty(window, 'PushManager');
    if (!sessionStorage.getItem('seeded')) { localStorage.setItem(key, value); sessionStorage.setItem('seeded', '1'); }
  }, [KEY, JSON.stringify(session(user))]);
  await page.goto(path);
  return server;
}

const tabButton = (page: Page) => page.getByRole('button', { name: /^동아리·학회/ }).locator('visible=true').first();
const ask = (page: Page) => page.getByRole('dialog', { name: '동아리 모집 글이 올라오면 알려 드릴까요?' });
const hint = (page: Page) => page.locator('.club-post-hint');
const end = (page: Page) => page.locator('.club-post-end button');
const rows = (page: Page) => page.locator('notice-rows-screen a.row');
const app = (page: Page, run: string) => page.evaluate(`(async () => { const app = document.querySelector('notice-app'); ${run} })()`);
/** 계정 정보까지 온 뒤에 탭을 고른다. */
async function enter(page: Page) {
  await rows(page).first().waitFor();
  await page.waitForFunction(() => { const a = document.querySelector('notice-app') as unknown as { subscriptionsLoading: boolean; pushStatus: string }; return !a.subscriptionsLoading && a.pushStatus !== 'checking'; });
  await page.waitForLoadState('networkidle');
  // 시험 브라우저는 알림 미지원으로 둔다(알림 패널이 끼지 않게). 창을 보려면 받을 수 있는 기기로 바꾼다.
  await app(page, `app.pushStatus = 'on';`);
  await tabButton(page).click();
  await expect(rows(page).first()).toContainText('시험동아리');
}

test('구독이 없어도 탭과 교내 글이 보이고, 외부 연합 글은 켠 사람에게만 보인다', async ({ page }) => {
  await open(page, 'account-a', { subscribed: false });
  await enter(page);
  await expect(rows(page)).toHaveCount(3);
});

test('직접 들어온 첫 방문에만 묻고, 바깥·Escape·뒤로·괜찮아요 어느 것으로 닫아도 다시 묻지 않는다', async ({ context }) => {
  for (const [index, close] of (['button', 'escape', 'back', 'backdrop'] as const).entries()) {
    const user = `account-${index}`;
    const page = await context.newPage();
    await open(page, user, {}, '/?api=sample/api/v1&tab=all');
    await enter(page);
    await expect(ask(page)).toBeVisible();
    // 안내 줄은 창 뒤에 처음부터 보인다(빈 띠를 두지 않고, 창을 닫아도 목록이 밀리지 않는다).
    await expect(hint(page)).toBeVisible();
    const widths = await ask(page).getByRole('button').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
    expect(widths[0]).toBe(widths[1]);
    const before = await rows(page).first().boundingBox();
    if (close === 'button') await ask(page).getByRole('button', { name: '괜찮아요' }).click();
    if (close === 'escape') await page.keyboard.press('Escape');
    if (close === 'back') await page.goBack();
    if (close === 'backdrop') await page.mouse.click(5, 5);
    await expect(ask(page)).toHaveCount(0);
    await expect(page).toHaveURL(/tab=club/);
    await expect(hint(page)).toBeVisible();
    expect((await rows(page).first().boundingBox())!.y).toBe(before!.y);
    await page.getByRole('button', { name: /^성대 공지/ }).locator('visible=true').first().click();
    await tabButton(page).click();
    await expect(ask(page)).toHaveCount(0);
    await page.close();
  }
});

test('앱을 켤 때 동아리 탭이 열려 있으면 묻지 않고, 직접 다시 고르면 묻는다', async ({ page }) => {
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=club');
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
  await expect(ask(page)).toHaveCount(0);
  await app(page, `app.pushStatus = 'on';`);
  await tabButton(page).click();
  await expect(ask(page)).toBeVisible();
});

test('알림이 이미 켜져 있거나 구독 정보를 못 받았으면 묻지 않는다', async ({ page, context }) => {
  await open(page, 'account-a', { notify: true });
  await enter(page);
  await expect(hint(page)).toBeVisible();
  await expect(ask(page)).toHaveCount(0);
  const other = await context.newPage();
  await open(other, 'account-b', { subsFail: true });
  await enter(other);
  await expect(ask(other)).toHaveCount(0);
  expect(await other.evaluate(() => localStorage.getItem('platform:user:account-b:club-ask'))).toBeNull();
});

test('알림 받기는 구독이 없으면 만들고 켜며, 기기 알림은 누른 동작 안에서 잇는다', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('push-sheet', `3:${Date.now()}`));
  const server = await open(page, 'account-a', { subscribed: false });
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
  await app(page, `app.pushStatus = 'off'; app.enablePush = async () => { window.gesture = navigator.userActivation.isActive; app.pushStatus = 'denied'; };`);
  await tabButton(page).click();
  // 빠른 두 번 누르기: 창은 첫 번째에 닫히고 저장은 한 번씩이다.
  await ask(page).getByRole('button', { name: '알림 받기' }).dblclick();
  await expect(page.locator('.toast')).toContainText('막아 두었어요');
  expect(await page.evaluate(() => (window as unknown as { gesture: boolean }).gesture)).toBe(true);
  expect(server.writes.map((write) => write.split(' ')[0])).toEqual(['POST', 'PATCH']);
  expect(server.writes[1]).toContain('"notifications_enabled":true');
});

test('다른 패널이 떠 있으면 이번에는 묻지 않고, 패널을 닫은 뒤 다시 들어오면 묻는다', async ({ page }) => {
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
  await app(page, `app.pushStatus = 'off';`);
  await expect(page.locator('.push-sheet')).toBeVisible();
  // 패널이 탭 막대를 가릴 수 있어 컨트롤러의 탭 고르기를 직접 부른다.
  await app(page, `app.openTab('club');`);
  await expect(rows(page).first()).toContainText('시험동아리');
  await expect(ask(page)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('platform:user:account-a:club-ask'))).toBeNull();
  await app(page, `app.pushStatus = 'on'; app.openTab('all'); await app.updateComplete; app.openTab('club');`);
  await expect(ask(page)).toBeVisible();
});

test('알림을 받을 수 없는 기기에는 묻지 않고, 저장 실패는 알린다', async ({ page, context }) => {
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await rows(page).first().waitFor();
  await page.waitForFunction(() => (document.querySelector('notice-app') as unknown as { pushStatus: string }).pushStatus === 'unsupported');
  await page.waitForLoadState('networkidle');
  await tabButton(page).click();
  await expect(rows(page).first()).toContainText('시험동아리');
  await expect(ask(page)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('platform:user:account-a:club-ask'))).toBeNull();
  const other = await context.newPage();
  await open(other, 'account-b', { saveFails: true });
  await enter(other);
  await ask(other).getByRole('button', { name: '알림 받기' }).click();
  await expect(other.locator('.toast')).toContainText('알림 설정을 저장하지 못했어요');
});

test('창을 닫은 뒤 앞으로 가기를 눌러도 빈 기록 칸에 머물지 않는다', async ({ page }) => {
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await enter(page);
  await ask(page).getByRole('button', { name: '괜찮아요' }).click();
  await expect.poll(() => page.evaluate(() => !!history.state?.clubAsk)).toBe(false);
  await page.goForward();
  await expect.poll(() => page.evaluate(() => !!history.state?.clubAsk)).toBe(false);
  await expect(ask(page)).toHaveCount(0);
});

test('계정이 바뀌면 물은 기록과 올리기 안내 닫음이 섞이지 않는다', async ({ page: first, context }) => {
  let page = first;
  await open(page, 'account-a');
  await enter(page);
  await page.keyboard.press('Escape');
  await hint(page).getByRole('button', { name: '올리기 안내 닫기' }).click();
  await expect(hint(page)).toHaveCount(0);
  page = await context.newPage();
  await open(page, 'account-b', {}, '/?api=sample/api/v1&tab=all');
  await enter(page);
  await expect(ask(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hint(page)).toBeVisible();
  await hint(page).getByRole('button', { name: '모집 공고 올리기' }).click();
  await expect(page.getByRole('dialog', { name: '모집 공고 올리기' })).toBeVisible();
});

test('설정의 모집 알림 스위치는 구독이 없어도 보인다', async ({ page }) => {
  const server = await open(page, 'account-a', { subscribed: false }, '/?api=sample/api/v1&view=settings&section=club');
  const toggle = page.getByRole('switch', { name: '교내 새 모집 글 모두 알림' });
  await expect(toggle).not.toBeChecked({ timeout: 15000 });
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(server.writes.map((write) => write.split(' ')[0])).toEqual(['POST', 'PATCH']);
});

for (const posts of [0, 1, 8, 9, 40]) {
  test(`글 ${posts}건: 올리기 길이 겹치지 않고 가로로 넘치지 않는다`, async ({ page }, testInfo) => {
    const mobile = testInfo.project.name.endsWith('mobile');
    if (mobile) await page.setViewportSize({ width: 360, height: 740 });
    await open(page, 'account-a', { posts, notify: true }, '/?api=sample/api/v1&tab=club');
    await page.waitForLoadState('networkidle');
    const named = page.getByRole('button', { name: '모집 공고 올리기', exact: true }).locator('visible=true');
    if (!posts) {
      await expect(page.getByText('지금 모집 중인 동아리·학회가 없어요')).toBeVisible();
      await expect(end(page)).toHaveCount(0);
      await expect(hint(page)).toHaveCount(0);
      await expect(named).toHaveCount(mobile ? 1 : 2);
    } else {
      await expect(rows(page)).toHaveCount(posts);
      // 위 한 줄이 보이는 동안에는 목록 끝 단추를 두지 않는다.
      await expect(hint(page)).toContainText('모집 공고를 직접 올릴 수 있어요');
      await expect(hint(page).getByRole('button', { name: '모집 공고 올리기' })).toHaveText('올리기');
      await expect(end(page)).toHaveCount(0);
      expect((await hint(page).boundingBox())!.height).toBeLessThanOrEqual(mobile ? 48 : 52);
      expect(await hint(page).evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
      if (mobile) expect((await rows(page).first().boundingBox())!.y).toBeLessThanOrEqual(740 * 0.43);
      await hint(page).getByRole('button', { name: '올리기 안내 닫기' }).click();
      // 닫은 뒤에는 글이 많아 도구 줄 단추가 안 보일 때를 위해 끝에 둔다.
      await expect(end(page)).toHaveCount(posts >= 9 ? 1 : 0);
      if (posts >= 9) expect((await end(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    if (mobile && posts) {
      // 거르기 줄은 360px에서 한 줄이다.
      const tops = await page.locator('.view-options button:visible').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
      expect(new Set(tops).size).toBe(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}

test('내가 올린 글 번호는 구독이 없어도 동아리 탭에 처음 들어올 때 한 번만 읽는다', async ({ page }) => {
  const server = await open(page, 'account-a', { subscribed: false, notify: true }, '/?api=sample/api/v1&tab=all');
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
  expect(server.mine).toBe(0);
  await enter(page);
  await expect.poll(() => page.evaluate(() => [...(document.querySelector('notice-app') as unknown as { clubMine: Set<string> }).clubMine])).toEqual(['club-campus/9100']);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^성대 공지/ }).locator('visible=true').first().click();
  await tabButton(page).click();
  await page.waitForLoadState('networkidle');
  expect(server.mine).toBe(1);
});

test('기기 알림이 꺼진 사람에게는 다른 알림도 온다고 말하고, 스스로 끈 사람에게는 묻지 않는다', async ({ page, context }) => {
  await page.addInitScript(() => localStorage.setItem('push-sheet', `3:${Date.now()}`));
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
  await app(page, `app.pushStatus = 'off';`);
  await tabButton(page).click();
  await expect(ask(page)).toContainText('이 기기 알림을 켜요. 켜 둔 다른 공지도 함께 와요');
  const other = await context.newPage();
  await other.addInitScript(() => localStorage.setItem('push-off', '1'));
  await open(other, 'account-b', {}, '/?api=sample/api/v1&tab=all');
  await rows(other).first().waitFor();
  await other.waitForLoadState('networkidle');
  await app(other, `app.pushStatus = 'off';`);
  await tabButton(other).click();
  await expect(rows(other).first()).toContainText('시험동아리');
  await expect(ask(other)).toHaveCount(0);
});

test('창이 떠 있는 동안에는 알림 패널이 올라오지 않는다', async ({ page }) => {
  await open(page, 'account-a', {});
  await enter(page);
  await expect(ask(page)).toContainText('설정에서 언제든 바꿀 수 있어요');
  await app(page, `app.pushStatus = 'off'; await app.updateComplete;`);
  await page.waitForTimeout(300);
  await expect(page.locator('.push-sheet')).toHaveCount(0);
});

test('설치 배너는 묻기를 미루지 않고, 창이 뜨면 숨는다', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith('mobile'), '설치 배너는 휴대폰에만 있다');
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
  await app(page, `app.install = { prompt() {} };`);
  await expect(page.locator('.install-banner')).toBeVisible();
  await app(page, `app.pushStatus = 'on'; app.openTab('club');`);
  await expect(ask(page)).toBeVisible();
  await expect(page.locator('.install-banner')).toHaveCount(0);
});

test('창이 열린 채 새로고침해도 뒤로 가기가 헛돌지 않는다', async ({ page }) => {
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await enter(page);
  await expect(ask(page)).toBeVisible();
  await page.reload();
  await rows(page).first().waitFor();
  await expect.poll(() => page.evaluate(() => !!history.state?.clubAsk)).toBe(false);
  await expect(ask(page)).toHaveCount(0);
});

test('창 위로 알림 누르기가 오면 창의 기록 칸을 걷고 그 글을 연다', async ({ page }) => {
  await open(page, 'account-a', {}, '/?api=sample/api/v1&tab=all');
  await enter(page);
  await expect(ask(page)).toBeVisible();
  await app(page, `const fake = {}; Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, get: () => fake });
    app.controller.onWorkerMessage({ data: { type: 'open-notice', noticeId: 'club-campus/9101' }, source: fake, ports: [{ postMessage() {}, close() {} }] });`);
  await expect(ask(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (document.querySelector('notice-app') as unknown as { selectedId: string | null }).selectedId)).toBe('club-campus/9101');
  expect(await page.evaluate(() => !!history.state?.clubAsk)).toBe(false);
});

test('PC에서 목록이 길어도 문서는 화면보다 길지 않다', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.endsWith('mobile'), '휴대폰은 창이 스크롤된다');
  await open(page, 'account-a', { posts: 40, notify: true }, '/?api=sample/api/v1&tab=club');
  await expect(rows(page)).toHaveCount(40);
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
  // 화면 낭독기용 글은 그대로 있다.
  await expect(rows(page).first().locator('.visually-hidden')).toHaveText(/읽지 않은 공지|읽은 공지/);
});
