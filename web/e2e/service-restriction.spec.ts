import { test, expect, type Page } from '@playwright/test';

// Supabase가 요청 제한(HTTP 402)을 걸어도 앱은 기기에 있던 목록을 그대로 보여 주고, 요청을 반복해 보내지 않으며, 로그인을 풀지 않는다.
// 가짜 Supabase 주소(mock-admin)로 뜨는 두 번째 서버(5191)에서 모든 요청을 가로챈다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
const BACKUP = 'https://skku-notice-backup.pages.dev';
const session = (id: string, expiresInSec = 36000) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: expiresInSec, expires_at: Math.floor(Date.now() / 1000) + expiresInSec,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2027-02-01T00:00:00Z' },   // 약관 안내(policy-notice.spec)가 뜨지 않는 새 계정
});

type State = { readAttempts: number; serverRead: Map<string, number>; user?: string; restricted: boolean; hits: number; rejected: number; reads: number; refreshes: number };
async function mock(page: Page, state: State) {
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
    state.hits += 1;
    if (url.pathname.startsWith('/auth/v1/token')) state.refreshes += 1;
    if (url.pathname.endsWith('/rest/v1/rpc/set_notice_read_v2')) state.readAttempts += 1;   // 제한 중이어도 네트워크에 닿은 시도는 모두 센다
    if (state.restricted) { state.rejected += 1; return route.fulfill({ status: 402, headers: cors, contentType: 'application/json', body: JSON.stringify({ message: 'Service restricted' }) }); }
    if (url.pathname.endsWith('/rest/v1/rpc/set_notice_read_v2')) {
      state.reads += 1;
      const body = JSON.parse(route.request().postData() ?? '{}') as { p_notice_id?: string };
      if (body.p_notice_id) state.serverRead.set(body.p_notice_id, state.reads);
      return json(state.reads);
    }
    if (url.pathname.endsWith('/rest/v1/user_notice_states') && state.serverRead.size) return json([...state.serverRead].map(([notice_id, rev]) => ({ notice_id, read_at: new Date().toISOString(), read_rev: rev, is_saved: false, saved_rev: 0 })));
    if (url.pathname.startsWith('/functions/v1/')) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{}' });
    if (url.pathname.startsWith('/auth/v1/token')) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(session(state.user ?? 'restricted-user')) });
    if (url.pathname.startsWith('/auth/v1/')) return json({});
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    if (url.pathname.endsWith('/rest/v1/user_source_subscriptions')) return json([{ source_id: 'skku-notice01' }]);
    if (url.pathname.includes('/rest/v1/rpc/')) return json({ code: 'PGRST202', message: 'function not found' }, 404);
    return json([]);
  });
}

test('402 from Supabase: cached list stays, requests stop, session survives, read writes stay queued', async ({ page }) => {
  test.setTimeout(60000);
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: false, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state);
  await page.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    localStorage.setItem('platform:onboarded:restricted-user', '1');
  }, [KEY, JSON.stringify(session('restricted-user'))]);
  const rows = page.locator('notice-rows-screen a.row');
  await page.goto('/?api=sample/api/v1');
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect.poll(() => page.evaluate(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    return !!(await loadListCache('restricted-user'));
  }), { timeout: 20000 }).toBe(true);

  // 제한이 걸리고 공개 피드도 받을 수 없는 상태에서 다시 연다.
  state.restricted = true; state.hits = 0;
  await page.route('**/sample/api/v1/notices.json', (route) => route.abort());
  await page.reload();
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(3000);
  const afterBurst = state.hits;
  expect(afterBurst).toBeLessThanOrEqual(40);
  expect(state.rejected).toBeGreaterThanOrEqual(1);   // 제한 응답(402)을 실제로 받았다

  // 직접 하는 조작(읽음)은 기기에 남고, 자동 새로고침 신호(탭이 다시 보임)는 요청을 만들지 않는다.
  await expect(rows.first()).toBeVisible();
  await rows.first().click();   // 휴대폰에서는 상세가 열리고 목록이 가려진다
  for (let i = 0; i < 5; i += 1) {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(500);
  }
  await page.waitForTimeout(15000);
  expect(state.hits - afterBurst).toBeLessThanOrEqual(2);

  expect(await page.evaluate((key) => !!localStorage.getItem(key), KEY)).toBe(true);
  await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
});

test('402 + expired access token on reopen: cached list shows (not the login screen), queued read is sent once after recovery', async ({ page }) => {
  test.setTimeout(90000);
  const state: State = { readAttempts: 0, serverRead: new Map(), user: 'expired-user', restricted: false, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state);
  await page.addInitScript(([key, value]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    localStorage.setItem('platform:onboarded:expired-user', '1');
  }, [KEY, JSON.stringify(session('expired-user'))]);
  const rows = page.locator('notice-rows-screen a.row');
  await page.goto('/?api=sample/api/v1');
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect.poll(() => page.evaluate(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    return !!(await loadListCache('expired-user'));
  }), { timeout: 20000 }).toBe(true);

  // 토큰이 이미 만료된 채로 제한 중에 다시 연다: 갱신 요청이 402로 막힌다.
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(session('expired-user', -3600))] as const);
  state.restricted = true; state.hits = 0; state.rejected = 0; state.refreshes = 0;
  await page.route('**/sample/api/v1/notices.json', (route) => route.abort());
  await page.reload();
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
  expect(state.refreshes).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate((key) => !!localStorage.getItem(key), KEY)).toBe(true);

  // 읽음은 기기에 남는다.
  await rows.first().click();
  await page.waitForTimeout(1500);
  const queueKey = 'platform:user:expired-user:read-queue';
  const queued = await page.evaluate((k) => Object.keys(JSON.parse(localStorage.getItem(k) ?? '{}')), queueKey);
  expect(queued.length).toBe(1);   // 누른 공지의 읽음이 기기에 남았다
  expect(state.readAttempts).toBe(0);   // 제한 중에는 네트워크에 한 번도 닿지 않았다

  // 제한이 풀렸다: 직접 새로고침에 해당하는 시험 창을 열고, 읽기 요청 하나가 통과하면 대기 중이던 읽음이 한 번만 올라간다.
  state.restricted = false;
  await page.unroute('**/sample/api/v1/notices.json');
  await page.evaluate(async () => {
    const { restriction } = await import('/src/service-restriction.ts');
    restriction.probe();
  });
  for (let i = 0; i < 4; i += 1) {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(1500);
  }
  await expect.poll(() => state.reads, { timeout: 20000 }).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(4000);
  expect(state.readAttempts).toBe(1);
  expect(state.reads).toBe(1);
  expect([...state.serverRead.keys()]).toEqual(queued);   // 누른 그 공지가 올라갔다
  expect(await page.evaluate((k) => Object.keys(JSON.parse(localStorage.getItem(k) ?? '{}')), queueKey)).toEqual([]);   // 올라간 뒤 대기열에서 빠졌다
  await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
});

test('402 from Supabase: pressing login explains the stop on our page instead of leaving for an error page', async ({ page }) => {
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: true, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state);
  await page.route(`${BACKUP}/**`, (route) => route.abort());   // 공지 복사본도 받지 못하면 로그인 화면에 남는다
  let left = false;
  page.on('request', (request) => { if (request.url().includes('/auth/v1/authorize')) left = true; });
  await page.goto('/?api=sample/api/v1');
  const login = page.getByRole('button', { name: 'Google로 계속하기' }).first();
  await login.click();
  await expect(page.getByRole('alert').filter({ hasText: '서비스가 잠시 중단됐습니다' })).toBeVisible();
  await expect(login).toBeEnabled();
  expect(left).toBe(false);
  // 풀린 뒤 다시 누르면 평소처럼 로그인으로 이동한다.
  state.restricted = false;
  await login.click();
  await expect.poll(() => left).toBe(true);
});

async function mockBackup(page: Page) {
  const notice = (n: number) => ({ id: `cse-notice/${n}`, source_id: 'cse-notice', article_no: String(n), title: n === 7 ? '아주 긴 제목입니다 '.repeat(9) : `모아 둔 공지 ${n}`, category: null,
    url: `https://cse.skku.edu/${n}`, posted_on: '2027-01-01', pinned: false, deadline: n === 1 ? '2099-01-01T14:59:00Z' : null, first_seen: null, expires_at: null });
  const notices = [...Array.from({ length: 45 }, (_, i) => notice(i + 1)), { ...notice(99), id: 'math-notice/99', source_id: 'math-notice', title: '수학과 장학 안내' }];
  await page.route(`${BACKUP}/**`, (route) => {
    const path = new URL(route.request().url()).pathname, headers = { 'access-control-allow-origin': '*' };
    if (path === '/v1/notices.json') return route.fulfill({ headers, json: { version: 1, generated_at: '2027-01-01T22:00:00Z', notices,
      sources: [{ id: 'cse-notice', name: '소프트웨어학과', url: 'https://cse.skku.edu/' }, { id: 'math-notice', name: '수학과', url: 'https://math.skku.edu/' }] } });
    const found = notices.find((item) => path === `/v1/n/${item.id}.json`);
    return found ? route.fulfill({ headers, json: { ...found, source_name: '학과', external: false, coop: false, body_private: false, body: `본문 ${found.article_no}`, body_html: `<p>본문 ${found.article_no}</p>`, attachments: [], fetched_at: '2027-01-01T22:00:00Z' } })
      : route.fulfill({ status: 404, headers, body: '' });
  });
}

test('402 from Supabase while signed out: collected notices can be searched and read, and login returns after recovery', async ({ page }) => {
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: true, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state); await mockBackup(page);
  await page.goto('/');
  const rows = page.locator('notice-rows-screen a.row');
  const wide = page.viewportSize()!.width >= 720;
  const find = page.getByRole('searchbox', { name: '공지 찾기' });
  const pickBoard = async (name: string) => {
    if (wide) { await page.locator('.sidebar').getByRole('button', { name, exact: true }).click(); return; }
    await page.getByRole('button', { name: /^게시판: / }).click();
    await page.getByRole('group', { name: '게시판' }).getByRole('button', { name, exact: true }).click();
  };
  await expect(rows).toHaveCount(30);
  await expect(page.getByText('로그인과 새 공지 수집이 잠시 중단됐습니다')).toBeVisible();
  // 원래 목록 화면과 같은 틀이다: PC는 창 전체 폭의 사이드바와 목록, 휴대폰은 아래 탭.
  expect(await page.locator('.app').evaluate((app) => Math.round(app.getBoundingClientRect().width))).toBe(page.viewportSize()!.width);
  await expect(page.locator('.sidebar')).toBeVisible({ visible: wide });
  await expect(page.locator('.tabbar')).toBeVisible({ visible: !wide });
  await page.getByRole('button', { name: '더 보기' }).click();
  await expect(rows).toHaveCount(46);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

  // 본문을 보고 돌아오면 보던 자리다.
  const top = () => page.evaluate((pane) => pane ? document.querySelector('.list-pane')!.scrollTop : scrollY, wide);
  await rows.nth(40).scrollIntoViewIfNeeded();
  const before = await top();
  expect(before).toBeGreaterThan(300);
  await rows.nth(40).click();
  await expect(page.getByText(/^본문 \d+$/)).toBeVisible();
  await page.getByRole('button', { name: /목록으로|상세 칸 닫기/ }).click();
  await expect(page.getByText(/^본문 \d+$/)).toHaveCount(0);
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(60);

  await pickBoard('수학과');
  await expect(rows).toHaveCount(1);
  await pickBoard('모든 게시판');
  await find.fill('없는 낱말');
  await expect(page.getByText('찾는 공지가 없습니다')).toBeVisible();
  await find.fill('장학');
  await rows.first().click();
  await expect(page.getByText('본문 99')).toBeVisible();
  expect(page.url()).toContain('notice=math-notice%2F99');
  await expect(page.getByText(/^로그인하/)).toHaveCount(0);   // 로그인할 수 없는 동안은 권하지 않는다
  await page.goBack();
  await expect(page.getByText('본문 99')).toHaveCount(0);
  await expect(find).toHaveValue('장학');
  if (wide) {   // 상세를 연 채 검색어를 이어 치면 상세만 닫히고 이 화면에 남는다
    await rows.first().click();
    await expect(page.getByText('본문 99')).toBeVisible();
    await find.press('End'); await find.pressSequentially(' 안내');
    await expect(page.getByText('본문 99')).toHaveCount(0);
    await expect(rows).toHaveCount(1);
    await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/$/);
    // 닫자마자 다른 공지를 눌러도 그 공지가 열리고, 뒤로 가기 한 번에 목록이다.
    await find.fill('');
    await rows.nth(0).click();
    await expect(page.getByText(/^본문 \d+$/)).toBeVisible();
    await page.evaluate(() => { (document.querySelector('[aria-label="상세 칸 닫기"]') as HTMLElement).click(); (document.querySelectorAll('notice-rows-screen a.row')[3] as HTMLElement).click(); });
    await expect(page).toHaveURL(/notice=cse-notice%2F\d+/);
    await expect(page.getByText(/^본문 \d+$/)).toBeVisible();
    await page.goBack();
    await expect(page.getByText(/^본문 \d+$/)).toHaveCount(0);
    await expect(rows).toHaveCount(30);
  }
  const tabs = wide ? page.locator('.sidebar nav') : page.locator('.tabbar');
  await tabs.getByRole('button', { name: /^저장/ }).click();
  await expect(page.getByText('저장한 공지는 로그인해야 볼 수 있습니다')).toBeVisible();
  await tabs.getByRole('button', { name: /^성대 공지/ }).click();
  await expect(rows).toHaveCount(30);

  await page.getByRole('button', { name: '로그인 다시 시도' }).click();
  await expect(page.getByRole('alert')).toContainText('서비스가 잠시 중단됐습니다');
  // 다시 열리면 새로고침하지 않아도 창으로 돌아왔을 때 로그인 화면이 나온다.
  state.restricted = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('button', { name: 'Google로 계속하기' }).first()).toBeVisible();
  await expect(rows).toHaveCount(0);
});

test('402 from Supabase in the installed app: shortcuts open their tab and updates still arrive', async ({ page }) => {
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: true, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state); await mockBackup(page);
  await page.route(/virtual:pwa-register/, (route) => route.fulfill({ contentType: 'text/javascript', body: 'export function registerSW(options) { window.testWorker = options; }' }));
  const newVersion = () => page.evaluate(() => (window as unknown as { testWorker: { onNeedRefresh(): void } }).testWorker.onNeedRefresh());
  const rows = page.locator('notice-rows-screen a.row');
  await page.goto('/?tab=saved');
  await expect(page.getByText('저장한 공지는 로그인해야 볼 수 있습니다')).toBeVisible();
  await page.goto('/');
  await expect(rows).toHaveCount(30);
  // 만진 뒤에는 저절로 다시 열지 않고 알림 줄로 묻는다.
  await rows.first().click();
  await expect(page.getByText(/^본문 \d+$/)).toBeVisible();
  await page.getByRole('button', { name: /목록으로|상세 칸 닫기/ }).click();
  await newVersion();
  const update = page.locator('.update-bar').getByRole('button', { name: '업데이트' });
  await expect(update).toBeVisible();
  const loaded = page.waitForEvent('load');
  await update.click();
  await loaded;
  await expect(rows).toHaveCount(30);
  // 아직 만지지 않은 화면은 바로 새 버전이 된다.
  const silent = page.waitForEvent('load');
  await newVersion();
  await silent;
  await expect(rows).toHaveCount(30);
  await expect(page.locator('.update-bar')).toHaveCount(0);
});

test('402 from Supabase: a shared link opens from the collected copy and leads to the list', async ({ page }) => {
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: true, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state); await mockBackup(page);
  await page.goto('/?notice=cse-notice%2F7');
  await expect(page.getByText('본문 7', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /목록으로|상세 칸 닫기/ }).click();
  await expect(page.locator('notice-rows-screen a.row')).toHaveCount(30);
});

test('402 from Supabase while signed in without a saved list: collected notices and bodies still open', async ({ page }) => {
  const state: State = { readAttempts: 0, serverRead: new Map(), restricted: true, hits: 0, rejected: 0, reads: 0, refreshes: 0 };
  await mock(page, state); await mockBackup(page);
  await page.addInitScript(([key, value]) => {
    localStorage.setItem(key, value);
    localStorage.setItem('platform:onboarded:restricted-user', '1');
  }, [KEY, JSON.stringify(session('restricted-user'))]);
  await page.goto('/');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible({ timeout: 25000 });
  await expect(page.getByRole('region', { name: '서비스 상태' })).toContainText('새 공지 수집, 저장, 알림이 잠시 중단됐습니다');
  await rows.filter({ hasText: '모아 둔 공지 10' }).first().click();
  await expect(page.getByText('본문 10', { exact: true })).toBeVisible({ timeout: 15000 });
  // 복사본은 이 기기의 계정 캐시에 남지 않는다.
  expect(await page.evaluate(async () => {
    const { loadListCache } = await import('/src/list-cache.ts');
    const { loadBodyCache } = await import('/src/body-cache.ts');
    return [await loadListCache('restricted-user'), await loadBodyCache('restricted-user', { id: 'cse-notice/10', changed_at: null } as never, () => true)];
  })).toEqual([null, null]);
});
