import { expect, test, type Page } from '@playwright/test';

// 약관·처리방침이 바뀐다는 안내 창: 기존 회원에게 한 번, 다른 창보다 먼저, 링크로 연 공지는 가리지 않는다.
// 로그인은 가짜 Supabase(mock-admin) 요청을 가로챈다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
// OCI 서버에 연결한 빌드(5192). 로그인 저장 이름은 Supabase 때와 같다(service-restriction.ts).
const SERVER_APP = 'http://127.0.0.1:5192';
const SERVER_KEY = 'sb-puspyfotjyxyhchbiudi-auth-token';
const POLICY_LINES = [
  '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)이 필요합니다. 이미 가입한 계정은 그대로 씁니다',
  '권리침해를 신고하는 방법과 처리 절차가 생겼습니다',
  '만 14세 이상만 가입하고 쓸 수 있습니다',
  '맞춤 판정과 요약을 함께 요청할 때 AI 업체에 보내는 정보를 안내합니다',
];
const NOTICE_DAY = '2027-01-01T12:00:00+09:00';
const session = (id: string, created: string) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: 4102444800,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: created },
});

interface Options { now?: string; created?: string; path?: string; canvas?: boolean; policySeen?: string; server?: boolean; serverSeen?: string; blocked?: boolean }
async function open(page: Page, user: string, options: Options = {}) {
  await page.clock.setFixedTime(new Date(options.now ?? NOTICE_DAY));
  // 본문 그림은 학교 서버에 있다. GitHub에서는 응답이 오지 않아 networkidle이 끝나지 않으므로 바로 끊는다.
  await page.route('https://www.skku.edu/**', (route) => route.abort());
  await page.route(options.server ? 'https://skku-notice-db.asw3521.workers.dev/**' : 'https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    if (options.blocked) return route.fulfill({ status: 402, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: '{}' });
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/rest/v1/user_source_subscriptions')) return json(route.request().method() === 'GET' ? [{ source_id: 'skku-notice01' }, { source_id: 'cse-notice' }] : null);
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    if (options.canvas && url.pathname.endsWith('/functions/v1/byok')) return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'OPTIONS', 'access-control-allow-headers': '*' } });
    if (options.canvas && url.pathname.endsWith('/rest/v1/user_canvas_tokens')) return json([{ token_hint: 'abcd', disabled_at: null, last_error: null, last_ok_at: null }]);
    return json(url.pathname.includes('/rpc/') ? null : []);
  });
  await page.addInitScript(({ key, value, policyKey, policySeen, serverKey, serverSeen }) => {
    Reflect.deleteProperty(window, 'PushManager');
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem(key, value);
      if (policySeen) localStorage.setItem(policyKey, policySeen);
      if (serverSeen) localStorage.setItem(serverKey, serverSeen);
      sessionStorage.setItem('seeded', '1');
    }
  }, {
    key: options.server ? SERVER_KEY : KEY,
    value: JSON.stringify(session(user, options.created ?? '2026-01-01T00:00:00Z')),
    policyKey: `platform:user:${user}:policy-seen`,
    policySeen: options.policySeen,
    serverKey: `platform:user:${user}:policy-server-seen`,
    serverSeen: options.serverSeen,
  });
  await page.goto(`${options.server ? SERVER_APP : ''}${options.path ?? '/?api=sample/api/v1'}`);
}

const sheet = (page: Page) => page.getByRole('dialog', { name: /(?:약관|약관·처리방침|개인정보 처리방침)이 바뀌/ });
const rows = (page: Page) => page.locator('notice-rows-screen a.row');
const app = (page: Page, run: string) => page.evaluate(`(async () => { const app = document.querySelector('notice-app'); ${run} })()`);
const seen = (page: Page, user: string) => page.evaluate((u) => localStorage.getItem(`platform:user:${u}:policy-seen`), user);
const tab = (page: Page, name: RegExp) => page.getByRole('button', { name }).locator('visible=true').first();
async function settled(page: Page) {
  await rows(page).first().waitFor();
  await page.waitForLoadState('networkidle');
}

test('기존 회원에게 한 번만 보이고, 어느 것으로 닫아도 본 것으로 친다', async ({ context }) => {
  for (const [index, close] of (['button', 'escape', 'back', 'backdrop'] as const).entries()) {
    const user = `account-${index}`;
    const page = await context.newPage();
    await open(page, user);
    await expect(sheet(page)).toBeVisible();
    await expect(sheet(page)).toHaveAccessibleName('약관·처리방침이 바뀌었습니다');
    await expect(sheet(page).getByRole('listitem')).toHaveText(POLICY_LINES);
    await expect(sheet(page)).not.toContainText('동의');
    if (close === 'button') await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
    if (close === 'escape') await page.keyboard.press('Escape');
    if (close === 'back') await page.goBack();
    if (close === 'backdrop') await page.mouse.click(5, 5);
    await expect(sheet(page)).toHaveCount(0);
    expect(await seen(page, user)).toBe('2027-01-01');
    await expect.poll(() => page.evaluate(() => !!history.state?.policy)).toBe(false);
    await page.reload();
    await settled(page);
    await expect(sheet(page)).toHaveCount(0);
    await page.close();
  }
});

test('보지 않은 채 새로고침하면 다시 보이고, 뒤로 가기가 헛돌지 않는다', async ({ page }) => {
  await open(page, 'account-a');
  await expect(sheet(page)).toBeVisible();
  const length = await page.evaluate(() => history.length);
  await page.reload();
  await expect(sheet(page)).toBeVisible();
  await expect(sheet(page)).toHaveCount(1);
  expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(length);
  expect(await seen(page, 'account-a')).toBeNull();
});

test('단추를 연달아 눌러도 한 번만 닫히고 화면이 남는다', async ({ page }) => {
  await open(page, 'account-a');
  await sheet(page).getByRole('button', { name: '확인', exact: true }).dblclick();
  await expect(sheet(page)).toHaveCount(0);
  await expect(rows(page).first()).toBeVisible();
  expect(await page.evaluate(() => !!history.state?.policy)).toBe(false);
});

test('글 링크는 새 창으로 열려 창이 그대로 남는다', async ({ page }) => {
  await open(page, 'account-a');
  for (const [name, path] of [['이용약관', 'terms'], ['개인정보 처리방침', 'privacy']] as const) {
    const popup = page.waitForEvent('popup');
    await sheet(page).getByRole('link', { name }).click();
    const opened = await popup;
    await expect(opened).toHaveURL(new RegExp(path));
    await opened.close();
    await expect(sheet(page)).toBeVisible();
  }
});

test('계정 A에서 본 기록은 B에 넘어가지 않는다', async ({ context }) => {
  const a = await context.newPage();
  await open(a, 'account-a');
  await a.keyboard.press('Escape');
  await a.close();
  const b = await context.newPage();
  await open(b, 'account-b');
  await expect(sheet(b)).toBeVisible();
});

test('12월 안내를 본 계정과 그 대상이 아니었던 계정에는 약관 변경만 보여 준다', async ({ context }) => {
  for (const [user, options] of [
    ['account-december-seen', { policySeen: '2026-12-28' }],
    ['account-december-late', { created: '2026-12-29T00:00:00+09:00' }],
    ['account-january', { created: '2027-01-01T23:59:59+09:00', now: '2027-01-02T00:00:00+09:00' }],
  ] as const) {
    const page = await context.newPage();
    await open(page, user, options);
    await expect(sheet(page)).toHaveAccessibleName('1월 1일부터 약관이 바뀌었습니다');
    await expect(sheet(page).getByRole('listitem')).toHaveText(POLICY_LINES.slice(0, 1));
    await expect(sheet(page).getByRole('link')).toHaveText(['이용약관']);
    await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    expect(await seen(page, user)).toBe('2027-01-01');
    await page.close();
  }
});

test('배포 다음 날부터 만든 계정과 가입 시각을 모르는 계정, 새 안내를 본 계정에는 보이지 않는다', async ({ context }) => {
  for (const [user, options] of [
    ['account-new', { created: '2027-01-02T00:00:00+09:00', now: '2027-01-02T00:00:00+09:00' }],
    ['account-unknown', { created: '' }],
    ['account-january-seen', { policySeen: '2027-01-01' }],
  ] as const) {
    const page = await context.newPage();
    await open(page, user, options);
    await settled(page);
    await expect(sheet(page)).toHaveCount(0);
    await page.close();
  }
});

test('시행일부터는 지난 시제로, 60일이 지나면 띄우지 않는다', async ({ context }) => {
  const after = await context.newPage();
  await open(after, 'account-a', { now: '2027-01-01T00:00:00+09:00' });
  await expect(sheet(after)).toHaveAccessibleName('약관·처리방침이 바뀌었습니다');
  await expect(sheet(after)).toContainText('처리 절차가 생겼습니다');
  const late = await context.newPage();
  await open(late, 'account-b', { now: '2027-03-03T00:00:00+09:00' });
  await settled(late);
  await expect(sheet(late)).toHaveCount(0);
});

test('알림 패널·설치 배너·AI 키 안내보다 먼저이고, 닫은 그 방문에는 이어서 띄우지 않는다', async ({ page }) => {
  await open(page, 'account-a');
  await expect(sheet(page)).toBeVisible();
  await app(page, `app.pushStatus = 'off'; app.install = { prompt() {} }; await app.updateComplete;`);
  await page.waitForTimeout(300);
  await expect(page.locator('.push-sheet, .install-banner, .ai-key-sheet')).toHaveCount(0);
  await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
  await page.waitForTimeout(300);
  await expect(page.locator('.push-sheet, .install-banner, .ai-key-sheet')).toHaveCount(0);
  await page.reload();
  await settled(page);
  await app(page, `app.pushStatus = 'off';`);
  await expect(page.locator('.push-sheet')).toBeVisible();
});

test('동아리 알림 창보다 먼저다', async ({ page }) => {
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push({ id: 'club-campus', name: '동아리·학회', url: 'https://skku-notice-platform.pages.dev/?club=campus', club: true });
    await route.fulfill({ response: res, json: data });
  });
  await open(page, 'account-a', { path: '/?api=sample/api/v1&tab=all' });
  await expect(sheet(page)).toBeVisible();
  await app(page, `app.openTab('club'); await app.updateComplete;`);
  await expect(page.getByRole('dialog')).toHaveCount(1);
});

test('공유·알림 링크로 연 공지는 가리지 않고, 목록으로 돌아오면 띄운다', async ({ page: first, context }, testInfo) => {
  await open(first, 'account-a');
  await settled(first);
  const id = await first.evaluate(() => (document.querySelector('notice-app') as unknown as { notices: { id: string }[] }).notices[0].id);
  await first.close();
  const page = await context.newPage();
  await open(page, 'account-b', { path: `/?api=sample/api/v1&notice=${encodeURIComponent(id)}` });
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('button', { name: /저장/ }).locator('visible=true').first()).toBeVisible();
  await page.waitForTimeout(500);
  await expect(sheet(page)).toHaveCount(0);
  // PC에서 다른 줄을 눌러 읽는 중에도 올라오지 않는다.
  if (!testInfo.project.name.endsWith('mobile')) {
    await rows(page).nth(1).click();
    await page.waitForTimeout(300);
    await expect(sheet(page)).toHaveCount(0);
    await tab(page, /^성대 공지/).click();
  } else await page.goBack();
  await expect(sheet(page)).toBeVisible();
});

test('창 위로 알림 누르기가 오면 창을 걷고 그 공지를 연 뒤 다음에 다시 알린다', async ({ page }) => {
  await open(page, 'account-a');
  await expect(sheet(page)).toBeVisible();
  const id = await page.evaluate(() => (document.querySelector('notice-app') as unknown as { notices: { id: string }[] }).notices[1].id);
  await app(page, `const fake = {}; Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, get: () => fake });
    app.controller.onWorkerMessage({ data: { type: 'open-notice', noticeId: ${JSON.stringify(id)} }, source: fake, ports: [{ postMessage() {}, close() {} }] });`);
  await expect(sheet(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (document.querySelector('notice-app') as unknown as { selectedId: string | null }).selectedId)).toBe(id);
  expect(await page.evaluate(() => !!history.state?.policy)).toBe(false);
  expect(await seen(page, 'account-a')).toBeNull();
});

test('공고만 올리는 기존 회원은 올리기 창을 닫은 뒤에 본다', async ({ page }) => {
  await open(page, 'account-a', { path: '/?api=sample/api/v1&view=settings' });
  await page.waitForFunction(() => !!(document.querySelector('notice-app') as unknown as { authUserId: string | null } | null)?.authUserId);
  await page.waitForLoadState('networkidle');
  await app(page, `app.loadClubPosts = () => Promise.resolve(); app.clubPosts = { status: 'ready', rows: [] }; app.clubFormOpen = true; app.clubOnly = true; app.requestUpdate();`);
  const form = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await expect(form).toBeVisible();
  await page.waitForTimeout(300);
  await expect(sheet(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toBeVisible();
  await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
  await expect(page.getByRole('heading', { name: '내가 올린 글' })).toBeVisible();
});

const GATEWAY_LINES = [
  '아이캠퍼스 정보 처리 변경일을 12월 28일에서 12월 27일 안내 공개 시점으로 앞당겼습니다',
  '학교에 직접 연결이 안 되면 아이캠퍼스 토큰과 과제 마감 같은 아이캠퍼스 정보가 AWS를 거칩니다',
  '원하지 않으면 설정의 아이캠퍼스에서 연결을 끊으면 됩니다',
];
/** 휴대폰은 360px, PC는 1440px에서 넘침이 없고 어느 줄도 가운뎃점으로 시작하지 않는다. */
async function expectFits(page: Page, project: string) {
  await page.setViewportSize({ width: project.endsWith('mobile') ? 360 : 1440, height: 780 });
  const found = await sheet(page).evaluate((el) => {
    const overflow = [el, ...el.querySelectorAll('*')].filter((node) => {
      const box = node.getBoundingClientRect();
      return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5);
    }).length;
    const starts: string[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      let top = -Infinity;
      for (let i = 0; i < node.data.length; i += 1) {
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const box = range.getClientRects()[0];
        if (!box || !box.width || !node.data[i].trim()) continue;
        if (box.top > top + box.height / 2) { starts.push(node.data[i]); top = box.top; }
      }
    }
    return { overflow, starts };
  });
  expect(found.overflow).toBe(0);
  expect(found.starts.length).toBeGreaterThan(3);
  expect(found.starts).not.toContain('·');
}
const gatewaySeen = (page: Page, user: string) => page.evaluate((u) => localStorage.getItem(`platform:user:${u}:policy-gateway-seen`), user);

test('앞의 안내를 닫은 계정도 아이캠퍼스를 연결했으면 창구 안내를 한 번 본다', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('platform:user:account-a:policy-seen', '2027-01-01');
    if (!localStorage.getItem('platform:user:account-a:policy-gateway-seen')) localStorage.setItem('platform:user:account-a:policy-gateway-seen', '2026-12-28');
  });
  await open(page, 'account-a', { canvas: true, now: '2026-12-27T12:00:00+09:00' });
  await expect(sheet(page)).toHaveAccessibleName('12월 27일부터 개인정보 처리방침이 바뀌었습니다');
  await expect(sheet(page).getByRole('listitem')).toHaveText(GATEWAY_LINES);
  await expect(sheet(page).getByRole('link')).toHaveText(['개인정보 처리방침']);
  await expectFits(page, testInfo.project.name);
  await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await gatewaySeen(page, 'account-a')).toBe('2026-12-27-revised');
  await page.reload();
  await settled(page);
  await expect(sheet(page)).toHaveCount(0);
});

test('둘 다 안 본 연결 계정은 창 하나에서 함께 보고 둘 다 본 것으로 남는다', async ({ page }, testInfo) => {
  await open(page, 'account-a', { canvas: true });
  await expect(sheet(page)).toHaveAccessibleName('약관·처리방침이 바뀌었습니다');
  await expect(sheet(page).getByRole('listitem')).toHaveText([...GATEWAY_LINES, ...POLICY_LINES]);
  await expect(sheet(page).getByRole('link')).toHaveText(['이용약관', '개인정보 처리방침']);
  await expectFits(page, testInfo.project.name);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  expect(await seen(page, 'account-a')).toBe('2027-01-01');
  expect(await gatewaySeen(page, 'account-a')).toBe('2026-12-27-revised');
});

test('12월 안내를 본 연결 계정은 약관과 창구 변경을 함께 본다', async ({ page }) => {
  await open(page, 'account-a', { canvas: true, policySeen: '2026-12-28' });
  await expect(sheet(page)).toHaveAccessibleName('약관·처리방침이 바뀌었습니다');
  await expect(sheet(page).getByRole('listitem')).toHaveText([...GATEWAY_LINES, POLICY_LINES[0]]);
  await expect(sheet(page).getByRole('link')).toHaveText(['이용약관', '개인정보 처리방침']);
});

test('연결했어도 두 안내의 대상에서 제외된 날부터 만든 계정에는 보이지 않는다', async ({ page }) => {
  await open(page, 'account-new', { canvas: true, created: '2027-01-02T00:00:00+09:00' });
  await settled(page);
  await expect(sheet(page)).toHaveCount(0);
});


test('옛 1월 시행 예고를 닫은 계정에도 두 변경을 함께 안내한다', async ({ page }, testInfo) => {
  await open(page, 'account-a', { created: '2026-12-28T09:00:00+09:00', policySeen: '2027-01-05' });
  await expect(sheet(page)).toHaveAccessibleName('약관·처리방침이 바뀌었습니다');
  await expect(sheet(page).getByRole('listitem')).toHaveText(POLICY_LINES);
  await expect(sheet(page).getByRole('link')).toHaveText(['이용약관', '개인정보 처리방침']);
  await expectFits(page, testInfo.project.name);
  await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
  expect(await seen(page, 'account-a')).toBe('2027-01-01');
});

const serverSeen = (page: Page, user: string) => page.evaluate((u) => localStorage.getItem(`platform:user:${u}:policy-server-seen`), user);

test('OCI 서버에 연결하면 예정 안내를 본 계정에도 옮긴 사실을 한 번 알린다', async ({ page }, testInfo) => {
  await open(page, 'account-server', { server: true, now: '2027-01-02T18:00:00+09:00', policySeen: '2027-01-01', serverSeen: '2027-01-02-server' });
  await expect(sheet(page)).toHaveAccessibleName('1월 2일부터 개인정보 처리방침이 바뀌었습니다');
  await expect(sheet(page).getByRole('listitem')).toHaveText([
    '계정과 저장한 정보를 성공의 OCI 서버로 옮겨 다시 쓸 수 있습니다',
    '옮기기 전에 저장한 일부 모집 글의 그림은 Supabase 이용량 제한이 풀릴 때까지 보이지 않습니다. 새 사진은 올리고 볼 수 있습니다',
    '제한이 풀리면 Supabase로 되돌립니다. OCI 서버 보관을 원하지 않으면 처리방침 8번의 메일로 요청해 주시기 바랍니다',
  ]);
  await expect(sheet(page).getByRole('link')).toHaveText(['개인정보 처리방침']);
  await expectFits(page, testInfo.project.name);
  await sheet(page).getByRole('button', { name: '확인', exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await serverSeen(page, 'account-server')).toBe('2027-01-02-server-moved');
  await page.reload();
  await settled(page);
  await expect(sheet(page)).toHaveCount(0);
});

test('OCI 서버에 연결해도 옮긴 뒤 가입한 계정에는 알리지 않는다', async ({ page }) => {
  await open(page, 'account-new', { server: true, created: '2027-01-03T00:00:00+09:00', now: '2027-01-03T09:00:00+09:00' });
  await settled(page);
  await expect(sheet(page)).toHaveCount(0);
});

test('Supabase에 연결한 앱은 막혀 있어도 OCI 서버 안내를 띄우지 않는다', async ({ page }) => {
  await open(page, 'account-a', { now: '2027-01-07T12:00:00+09:00', policySeen: '2027-01-01', blocked: true });
  await expect(page.getByText(/중단됐습니다/).first()).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(sheet(page)).toHaveCount(0);
});
