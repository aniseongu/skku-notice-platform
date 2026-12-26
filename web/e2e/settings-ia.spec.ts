import { expect, test, type Locator, type Page } from '@playwright/test';

// 설정 구조(2026-12-25): 받을 게시판 분리, 모집 공고 올리기 자리, 소개 글은 AI 연결, 공고만 올리는 계정의 약관·삭제.
type AppHandle = Record<string, unknown>;
const profile = { programs: [{ college: '경영대학', department: '경영학과' }], year: 3, semester: null, enrollmentStatus: '재학', militaryService: null,
  onboardedAt: 'x', interests: '', wants: '', avoids: '', university3pInternshipSelected: true, university3pInternshipDone: false };
const signedIn = { authUserId: 'account-a', authName: '홍길동', authEmail: 'a@g.skku.edu', profile, profileStatus: 'ready', onboardingDismissed: true, settingsCapped: true };

const patch = (page: Page, values: AppHandle) => page.evaluate((v) => {
  const app = document.querySelector('notice-app') as unknown as AppHandle & { requestUpdate(): void };
  app.loadClubPosts = () => Promise.resolve();
  Object.assign(app, v);
  app.requestUpdate();
}, values);
const open = async (page: Page, query: string, values: AppHandle = signedIn) => {
  await page.goto(`/?${query}${query ? '&' : ''}api=sample/api/v1`);
  await page.waitForLoadState('networkidle');
  await patch(page, values);
};
const form = (page: Page) => page.getByRole('dialog', { name: '모집 공고 올리기' });
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

/** 단추를 눌러 창을 열고 닫으면 주소·스크롤이 그대로이고 초점이 돌아온다. */
async function openAndClose(page: Page, button: Locator, back: Locator = button) {
  await button.scrollIntoViewIfNeeded();
  const where = () => page.evaluate(() => [location.search, window.scrollY, ...Array.from(document.querySelectorAll('.list-pane, .sidebar'), (el) => el.scrollTop)]);
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44 - 4);
  await button.focus();
  const before = await where();
  await button.click();
  await expect(form(page)).toBeVisible();
  await noOverflow(page);
  await page.keyboard.press('Escape');
  await expect(form(page)).toHaveCount(0);
  await expect(back).toBeFocused();
  expect(await where()).toEqual(before);
}

for (const width of [360, 412, 1440]) {
  test(`모집 공고 올리기는 설정 첫 화면과 동아리·학회 설정에서 한 번에 열린다 (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, 'view=settings');
    const screen = page.locator('platform-settings-screen');
    const home = screen.getByRole('region', { name: '동아리·학회' }).getByRole('button', { name: '모집 공고 올리기' });
    expect((await home.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // 앱 안에서 이어지는 줄이라 옆의 다른 줄과 같은 화살표이고 오른쪽 선이 같다.
    const right = async (row: Locator) => { const box = (await row.locator('.settings-chevron').boundingBox())!; return box.x + box.width; };
    expect(Math.abs(await right(home) - await right(screen.getByRole('link', { name: '동아리·학회 알림과 내 글' })))).toBeLessThan(0.5);
    await openAndClose(page, home);
    await screen.getByRole('link', { name: '동아리·학회 알림과 내 글' }).click();
    const inside = screen.getByRole('region', { name: '내가 올린 글' }).getByRole('button', { name: '모집 공고 올리기' });
    expect((await inside.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await openAndClose(page, inside);
    await noOverflow(page);
  });
}

// 왼쪽 메뉴 대신 동아리·학회 탭의 도구 줄에서 한 번에 연다(클릭 수는 club-submit.spec의 첫 시험).
test('PC와 좁은 PC의 왼쪽 메뉴에는 설정만 있고 올리기는 없다', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await open(page, '');
  const foot = page.locator('.side-foot');
  await expect(foot.getByRole('button')).toHaveText(['설정']);
  await expect(page.locator('.sidebar').getByRole('button', { name: '모집 공고 올리기' })).toHaveCount(0);
  // 낮은 화면에서도 설정은 잘리지 않는다.
  await expect(foot.getByRole('button', { name: '설정' })).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 900, height: 700 });
  await page.getByRole('button', { name: '메뉴 열기' }).click();
  await expect(foot.getByRole('button')).toHaveText(['설정']);
});

test('로그인 전의 "모집 공고 올리기"는 올리기용 로그인으로 이어진다', async ({ page }) => {
  await open(page, 'view=settings', {});
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as AppHandle;
    app.signIn = (forPost?: boolean) => { (window as unknown as { signIns: unknown[] }).signIns = [forPost]; return Promise.resolve(); };
  });
  await page.locator('platform-settings-screen').getByRole('button', { name: '모집 공고 올리기' }).click();
  expect(await page.evaluate(() => (window as unknown as { signIns: unknown[] }).signIns)).toEqual([true]);
  await expect(form(page)).toHaveCount(0);
});

test('받을 게시판은 따로 있는 쪽이고, 알림 쪽의 옛 주소에서도 한 번에 간다', async ({ page }) => {
  await open(page, 'view=settings&section=notifications');
  const screen = page.locator('platform-settings-screen');
  await expect(page.getByRole('heading', { name: '알림', level: 1 })).toBeVisible();
  await expect(screen.getByRole('region', { name: '받을 게시판' }).locator('.order-list')).toHaveCount(0);
  await screen.getByRole('link', { name: '받을 게시판' }).click();
  await expect(page).toHaveURL(/section=boards/);
  await expect(page.getByRole('heading', { name: '받을 게시판', level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/section=notifications/);
  await open(page, 'view=settings&section=boards');
  await expect(page.getByRole('heading', { name: '받을 게시판', level: 1 })).toBeVisible();
});

test('연합 동아리 알림 줄은 연합을 받을 때만 알림 쪽에도 있고 같은 값이다', async ({ page }) => {
  await open(page, 'view=settings&section=notifications', { ...signedIn, subscriptions: ['club-campus'], clubNotify: {} });
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { sources: { id: string }[]; requestUpdate(): void };
    app.sources = [...app.sources, ...['club-campus', 'club-federation'].map((id) => ({ id, name: id, club: true }))];
    app.requestUpdate();
  });
  const screen = page.locator('platform-settings-screen');
  const federation = screen.getByRole('switch', { name: '연합 동아리 알림' });
  await expect(screen.getByRole('switch', { name: '동아리·학회 알림' })).toBeVisible();
  await expect(federation).toHaveCount(0);
  await patch(page, { subscriptions: ['club-campus', 'club-federation'], clubNotify: { 'club-federation': true } });
  await expect(federation).toBeChecked();
});

test('소개 글은 AI 연결에 있다: 키도 글도 없으면 한 줄, 쓴 글은 키가 없어도 고치고 지울 수 있다', async ({ page }) => {
  await open(page, 'view=settings&section=profile');
  await expect(page.locator('platform-settings-screen').getByRole('textbox', { name: '관심 분야' })).toHaveCount(0);
  const byok = { byokOn: true, byokLoading: false, byokError: '', byokStatus: null, aiKeys: [] };
  await open(page, 'view=settings&keys=1', { ...signedIn, ...byok });
  const screen = page.locator('platform-settings-screen');
  const about = screen.getByRole('region', { name: '나를 소개해요 (선택)' });
  await expect(about).toContainText('AI 키를 연결하면 나를 소개하는 글을 적을 수 있어요');
  await expect(about.getByRole('textbox')).toHaveCount(0);
  await patch(page, { profile: { ...profile, interests: '데이터 분석' } });
  const interests = about.getByRole('textbox', { name: '관심 분야' });
  await expect(interests).toHaveValue('데이터 분석');
  await expect(about).toContainText('AI 키를 연결하면 그 업체로 보내요');
  await interests.fill('');
  await expect(about.getByRole('button', { name: '저장하기' })).toBeEnabled();
  // 같은 내용을 다시 읽어 와도 쓰던 글은 그대로다.
  await interests.fill('쓰던 글');
  await patch(page, { profile: { ...profile, interests: '데이터 분석' } });
  await expect(interests).toHaveValue('쓰던 글');
  const key = (provider: string) => ({ provider, keyHint: 'abcd', model: 'm', disabled: false, lastError: null, usedToday: 0 });
  await patch(page, { aiKeys: [key('groq')] });
  await expect(about).toContainText('Groq로 보내요');
  await expect(about).not.toContainText('Google');
  await patch(page, { byokStatus: { keyHint: 'DDDD', model: 'm', disabled: false, lastError: null, usedToday: 0 } });
  await expect(about).toContainText('Gemini(Google)·Groq로 보내요');
});

for (const width of [360, 412]) {
  test(`공고만 올리는 계정의 화면에도 약관, 처리방침, 계정 삭제가 있다 (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/?api=sample/api/v1');
    await page.locator('notice-rows-screen a.row').first().waitFor();
    await page.evaluate(() => sessionStorage.setItem('club-post-intent', JSON.stringify({ at: Date.now() })));
    await patch(page, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: false });
    await expect(form(page)).toBeVisible();
    await page.keyboard.press('Escape');
    const terms = page.getByRole('link', { name: '이용약관' }), privacy = page.getByRole('link', { name: '개인정보 처리방침' });
    await expect(terms).toHaveAttribute('href', './terms.html');
    await expect(privacy).toHaveAttribute('href', './privacy.html');
    const weight = (target: typeof terms) => target.evaluate((el) => getComputedStyle(el.querySelector('.setting-name') ?? el).fontWeight);
    expect(await weight(privacy)).toBe(await weight(terms));
    const remove = page.getByRole('button', { name: '계정 삭제' });
    for (const target of [terms, privacy, remove]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await remove.click();
    await expect(page.getByRole('dialog', { name: '계정을 삭제할까요?' })).toBeVisible();
    await noOverflow(page);
  });
}

/** 확인창은 처음 누른 자리에 "삭제하기"를 두지 않고, 닫기·Esc·바깥·뒤로 가기로 닫히며 삭제 중에는 닫히지 않는다. */
for (const width of [360, 412, 1440]) {
  for (const where of ['설정', '공고만 올리는 화면'] as const) {
    test(`계정 삭제 확인창 (${where}, ${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: width < 720 ? 700 : 800 });
      if (where === '설정') await open(page, 'view=settings');
      else {
        await page.goto('/?api=sample/api/v1');
        await page.locator('notice-rows-screen a.row').first().waitFor();
        await page.evaluate(() => sessionStorage.setItem('club-post-intent', JSON.stringify({ at: Date.now() })));
        await patch(page, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: false });
        await page.keyboard.press('Escape');
      }
      await page.evaluate(() => {
        const app = document.querySelector('notice-app') as unknown as AppHandle & { requestUpdate(): void };
        const w = window as unknown as { removed: number }; w.removed = 0;
        app.deleteAccount = () => { w.removed += 1; app.accountBusy = true; app.requestUpdate(); return Promise.resolve(); };
      });
      const removed = () => page.evaluate(() => (window as unknown as { removed: number }).removed);
      const link = page.getByRole('button', { name: '계정 삭제' }), sheet = page.getByRole('dialog', { name: '계정을 삭제할까요?' });
      await link.scrollIntoViewIfNeeded();
      const url = page.url();
      const at = (await link.boundingBox())!;
      // 같은 자리를 두 번 눌러도 삭제되지 않는다.
      await page.mouse.dblclick(at.x + at.width / 2, at.y + at.height / 2);
      expect(await removed()).toBe(0);
      await page.waitForTimeout(600);   // 창이 닫힌 직후 같은 자리의 누름은 버린다(빠른 두 번 누름)
      if (!await sheet.count()) await link.click();
      await expect(sheet).toBeVisible();
      await page.waitForTimeout(300);   // 올라오는 동작이 끝난 뒤의 자리를 잰다
      const close = sheet.getByRole('button', { name: '닫기' }), confirm = sheet.locator('button.danger');
      const left = (await close.boundingBox())!, right = (await confirm.boundingBox())!;
      expect(left.x).toBeLessThan(right.x);
      expect(Math.abs(left.width - right.width)).toBeLessThanOrEqual(1);
      expect(left.height).toBeGreaterThanOrEqual(44);
      expect(right.x >= at.x + at.width || right.x + right.width <= at.x || right.y >= at.y + at.height || right.y + right.height <= at.y).toBe(true);
      await noOverflow(page);
      const closedBack = async () => { await expect(sheet).toHaveCount(0); await expect(link).toBeFocused(); expect(page.url()).toBe(url); };
      await close.click(); await closedBack();
      await link.click(); await page.keyboard.press('Escape'); await closedBack();
      await link.click(); await page.mouse.click(5, 5); await closedBack();
      await link.click(); await expect(sheet).toBeVisible(); await page.goBack(); await closedBack();
      await link.click(); await confirm.click(); await confirm.click({ force: true });
      expect(await removed()).toBe(1);
      await page.keyboard.press('Escape'); await page.mouse.click(5, 5);
      await expect(sheet).toBeVisible();
      await page.goBack();
      await expect(sheet).toBeVisible();
    });
  }
}

test('계정 삭제 확인창의 닫기를 연달아 눌러도 설정을 벗어나지 않는다', async ({ page }) => {
  await open(page, '');
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { openSettings(section: string | null): void }).openSettings(null));
  await patch(page, signedIn);
  const url = page.url();
  await page.getByRole('button', { name: '계정 삭제' }).click();
  const sheet = page.getByRole('dialog', { name: '계정을 삭제할까요?' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: '닫기' }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(sheet).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(page.url()).toBe(url);
  await expect(page.locator('platform-settings-screen')).toBeVisible();
  // 다시 열어 닫을 수 있다.
  await page.getByRole('button', { name: '계정 삭제' }).click();
  await sheet.getByRole('button', { name: '닫기' }).click();
  await expect(sheet).toHaveCount(0);
  expect(page.url()).toBe(url);
});

// 창을 닫은 단추를 빠르게 두 번 누르면 두 번째 누름이 아래 줄에 닿았다(오픈소스 링크가 새 탭으로 열림).
for (const which of ['모집 글 창', '계정 삭제 창'] as const) {
  test(`${which}의 닫기를 빠르게 두 번 눌러도 두 번째 누름은 아래에 닿지 않는다`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await open(page, 'view=settings');
    const opener = which === '모집 글 창'
      ? page.locator('platform-settings-screen').getByRole('region', { name: '동아리·학회' }).getByRole('button', { name: '모집 공고 올리기' })
      : page.getByRole('button', { name: '계정 삭제' });
    await opener.click();
    const sheet = page.getByRole('dialog', { name: which === '모집 글 창' ? '모집 공고 올리기' : '계정을 삭제할까요?' });
    await expect(sheet).toBeVisible();
    await page.waitForTimeout(400);
    const at = (await sheet.getByRole('button', { name: '닫기' }).boundingBox())!;
    const x = at.x + at.width / 2, y = at.y + at.height / 2;
    await page.evaluate(() => {
      const w = window as unknown as { under: number }; w.under = 0;
      document.addEventListener('click', (event) => { if (!(event.target as Element).closest('dialog')) { w.under += 1; event.preventDefault(); } });
    });
    const under = () => page.evaluate(() => (window as unknown as { under: number }).under);
    await page.mouse.click(x, y);
    await expect(sheet).toHaveCount(0);
    await page.mouse.click(x, y);
    expect(await under()).toBe(0);
    await page.mouse.click(x + 60, y);   // 다른 자리는 막지 않는다
    expect(await under()).toBe(1);
    await page.waitForTimeout(600);
    await page.mouse.click(x, y);        // 조금 뒤의 누름도 막지 않는다
    expect(await under()).toBe(2);
  });
}

test('저장이 0건이면 PC 왼쪽의 키워드·게시판 묶음을 숨기고 탭과 아래 단추는 그대로 둔다', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await open(page, '');
  const side = page.locator('.sidebar'), saved = side.getByRole('button', { name: /^저장/ }), foot = side.locator('.side-foot');
  const before = [await saved.boundingBox(), await foot.boundingBox()];
  await expect(side.getByText('관심 키워드', { exact: true })).toBeVisible();
  await saved.click();
  await expect(page.getByText('관심 키워드', { exact: true })).toHaveCount(0);
  await expect(side.getByRole('button', { name: '게시판 더 고르기' })).toHaveCount(0);
  expect([await saved.boundingBox(), await foot.boundingBox()]).toEqual(before);
});

test('알림 쪽의 "받을 게시판" 줄은 위 스위치 줄과 선으로 나뉜다', async ({ page }) => {
  await open(page, 'view=settings&section=notifications');
  await patch(page, { devicesLoaded: true, devices: [], notifyKinds: { school: true, coop: true, intern: true } });
  const link = page.locator('platform-settings-screen').getByRole('region', { name: '받을 알림' }).getByRole('link', { name: '받을 게시판' });
  expect(await link.evaluate((node) => getComputedStyle(node.parentElement!).borderTopWidth)).toBe('1px');
});

test('알림 받을 동아리 줄은 고른 수를 보이고 0곳이면 아직 안 골랐다고 말한다', async ({ page }) => {
  await open(page, 'view=settings&section=club');
  const row = page.locator('platform-settings-screen').getByRole('link', { name: /알림 받을 동아리/ });
  for (const [count, text] of [[0, '아직 안 골랐어요'], [3, '3곳']] as const) {
    await page.evaluate((value) => {
      const app = document.querySelector('notice-app') as unknown as { controller: { loadClubFollowCount(): Promise<void>; clubFollowCount: number; subscriptions: string[]; sources: unknown[] } };
      app.controller.sources = [{ id: 'club-campus', name: '교내 동아리·학회', url: '', club: true }];
      app.controller.loadClubFollowCount = () => Promise.resolve();
      app.controller.subscriptions = ['club-campus'];
      app.controller.clubFollowCount = value;
    }, count);
    await expect(row).toContainText(text);
  }
});

test('삭제 창이 뜬 채 계정이 사라지면 창의 기록 칸과 스크롤 복원 설정도 걷는다', async ({ page }) => {
  await open(page, '');
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { openSettings(section: string | null): void }).openSettings(null));
  await patch(page, signedIn);
  await page.getByRole('button', { name: '계정 삭제' }).click();
  await expect(page.getByRole('dialog', { name: '계정을 삭제할까요?' })).toBeVisible();
  await patch(page, { authUserId: null });
  await expect(page.getByRole('dialog', { name: '계정을 삭제할까요?' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => [history.state?.deleteSheet ?? null, history.scrollRestoration])).toEqual([null, 'auto']);
});

test('PC 왼쪽 메뉴의 아래 안내 링크는 한 줄이다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '');
  for (const [width, height] of [[720, 800], [900, 700], [1080, 800], [1280, 800], [1920, 500]]) {
    await page.setViewportSize({ width, height });
    if (width < 1080) await page.getByRole('button', { name: '메뉴 열기' }).click();
    const links = page.locator('aside .site-note > div > *');
    await expect(links).toHaveCount(3);
    const boxes = await links.evaluateAll((list) => list.map((el) => { const r = el.getBoundingClientRect(); return { y: r.y, height: r.height, fits: el.scrollWidth <= el.clientWidth + 1 }; }));
    expect(new Set(boxes.map((b) => Math.round(b.y))).size, `${width}px`).toBe(1);
    for (const box of boxes) { expect(box.height).toBeGreaterThanOrEqual(44); expect(box.height).toBeLessThan(48); expect(box.fits).toBe(true); }
    expect(await page.locator('aside.sidebar').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width < 1080) await page.locator('button[aria-label="메뉴 닫기"]').click({ position: { x: width - 20, y: 20 } });
  }
});

for (const width of [360, 1440]) {
  test(`설정 첫 화면의 연결 세 줄은 상태를 같은 자리에 말하고, 모르면 비운다 (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, 'view=settings');
    const conn = page.locator('platform-settings-screen').getByRole('region', { name: '연결' });
    const states = () => conn.getByRole('link').evaluateAll((els) => els.map((el) => el.querySelector('.setting-help')?.textContent ?? ''));
    await patch(page, { byokOn: true, byokLoading: false, aiKnown: false, canvasKnown: false, calendarKnown: false });
    await expect.poll(states).toEqual(['', '', '']);
    await patch(page, { aiKnown: true, canvasKnown: true, calendarKnown: true });
    await expect.poll(states).toEqual(['연결 안 됨', '연결 안 됨', '연결 안 됨']);
    const gemini = { keyHint: 'DDDD', model: 'm', disabled: false, lastError: null, usedToday: 0 };
    const canvas = { keyHint: 'abcd', disabled: false, lastError: null, lastOkAt: null };
    await patch(page, { byokStatus: gemini, canvasStatus: canvas, calendarId: 'c', calendarAuto: { active: true, error: null, lastRunAt: null } });
    await expect.poll(states).toEqual(['Gemini 연결됨', '연결됨', '연결됨']);
    await patch(page, { byokStatus: { ...gemini, disabled: true }, canvasStatus: { ...canvas, disabled: true }, calendarAuto: { active: false, error: '다시 허용해 주세요', lastRunAt: null } });
    await expect.poll(states).toEqual(['키를 확인해 주세요', '연결이 끊겼어요', '연결이 끊겼어요']);
    await patch(page, { canvasStatus: { ...canvas, lastError: '토큰 확인' } });
    await expect.poll(states).toEqual(['키를 확인해 주세요', '가져오지 못하고 있어요', '연결이 끊겼어요']);
    await noOverflow(page);
    // 로그인 전에는 말하지 않는다.
    await patch(page, { authUserId: null });
    await expect.poll(states).toEqual(['', '', '']);
  });
}

for (const width of [360, 412, 1440]) {
  test(`받을 게시판의 설명은 순서 바꾸기와 같은 줄 왼쪽에 한 줄이고, 모드가 바뀌어도 자리가 그대로다 (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, 'view=settings&section=boards', { ...signedIn, subscriptions: ['skku-notice01', 'cse-notice'], subscriptionsLoading: false, subscriptionsError: '' });
    const screen = page.locator('platform-settings-screen');
    const lead = screen.locator('.settings-head-lead'), button = screen.locator('.head-action'), list = screen.locator('.order-list');
    await expect(lead).toHaveText('켠 순서대로 목록에 보여요');
    await expect(button).toHaveText('순서 바꾸기');
    const boxes = async () => ({ lead: (await lead.boundingBox())!, button: (await button.boundingBox())!, list: (await list.boundingBox())! });
    const before = await boxes();
    expect(before.lead.height).toBeLessThanOrEqual(21);
    expect(before.lead.x + before.lead.width).toBeLessThanOrEqual(before.button.x);
    expect(Math.abs((before.lead.y + before.lead.height / 2) - (before.button.y + before.button.height / 2))).toBeLessThanOrEqual(1);
    await noOverflow(page);
    await button.click();
    await expect(lead).toHaveText('끌어서 순서를 바꿔요');
    await expect(button).toHaveText('완료');
    const after = await boxes();
    expect(after.list.y).toBe(before.list.y);
    expect(after.lead.y).toBe(before.lead.y);
    expect(after.button.y).toBe(before.button.y);
    expect(Math.abs((after.button.x + after.button.width) - (before.button.x + before.button.width))).toBeLessThanOrEqual(1);
    await patch(page, { subscriptions: ['cse-notice'] });
    await expect(lead).toHaveText('켠 순서대로 목록에 보여요');
    await expect(button).toHaveCount(0);
    await patch(page, { subscriptions: [] });
    await expect(lead).toHaveCount(0);
    await expect(screen.getByText('아직 받는 게시판이 없어요. 아래에서 골라 주세요')).toBeVisible();
  });
}

const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
for (const manual of [false, true]) {
  test.describe(`화면 묶음 정렬 (${manual ? '설치 안내' : '설치 단추'})`, () => {
    if (manual) test.use({ userAgent: IPAD });
    for (const width of [360, 412, 1024, 1440]) {
      test(`이름은 왼쪽 선, 조작은 오른쪽 선에 맞고 세로 가운데다 (${width}px)`, async ({ page }, info) => {
        await page.setViewportSize({ width, height: 900 });
        await open(page, 'view=settings');
        if (!manual) await page.evaluate(() => {
          const app = document.querySelector('notice-app') as unknown as { install: unknown; requestUpdate(): void };
          app.install = { prompt: () => Promise.resolve() };
          app.requestUpdate();
        });
        const screen = page.locator('platform-settings-screen');
        const rows = screen.getByRole('region', { name: '화면', exact: true }).locator('.setting');
        await expect(rows.locator('.setting-name')).toHaveText(['화면 모드', '앱 설치', '단축키']);
        const boxes = await rows.evaluateAll((els) => els.map((el) => {
          const rect = (node: Element | null) => node?.getBoundingClientRect().toJSON() as DOMRect | undefined;
          const help = el.querySelector('.setting-help');
          return { row: rect(el)!, text: rect(el.querySelector('.setting-text'))!, name: rect(el.querySelector('.setting-name'))!,
            control: rect(el.querySelector('.setting-control > *')), lines: help ? help.getBoundingClientRect().height / 20 : 0,
            buttons: Array.from(el.querySelectorAll('button'), (button) => button.getBoundingClientRect().toJSON() as DOMRect),
            pad: [getComputedStyle(el).paddingTop, getComputedStyle(el).paddingBottom] };
        }));
        await screen.getByRole('region', { name: '화면', exact: true }).screenshot({ path: info.outputPath(`view-${width}.png`) });
        for (const box of boxes) {
          expect(Math.abs(box.name.x - boxes[0].name.x)).toBeLessThanOrEqual(2);
          expect(box.pad).toEqual(['16px', '16px']);
          if (!box.control) continue;
          expect(Math.abs(box.control.right - box.row.right)).toBeLessThanOrEqual(2);
          expect(Math.abs(box.control.y + box.control.height / 2 - (box.text.y + box.text.height / 2))).toBeLessThanOrEqual(2);
          // 칸이 아니라 글자 자체가 가운데여야 한다(설명 없는 줄에서 글자가 위에 붙던 문제).
          if (!box.lines) expect(Math.abs(box.control.y + box.control.height / 2 - (box.name.y + box.name.height / 2))).toBeLessThanOrEqual(2);
          for (const button of box.buttons) {
            if (width < 720) { expect(button.height).toBeGreaterThanOrEqual(44); expect(button.width).toBeGreaterThanOrEqual(44); }
          }
        }
        expect(boxes[0].lines).toBe(1);
        expect(new Set(boxes[0].buttons.map((button) => button.y)).size).toBe(1);
        await noOverflow(page);
      });
    }
  });
}
