import { expect, test, type Page } from '@playwright/test';

const rows = 'notice-rows-screen a.row';
const source = { id: 'update-intern', name: '업데이트 시험 게시판', url: 'https://example.com', external: true };
const notices = Array.from({ length: 60 }, (_, index) => ({
  id: `${source.id}/${index + 1}`, source_id: source.id, article_no: String(index + 1),
  title: `업데이트 시험 공고 ${index + 1}`, url: `${source.url}/${index + 1}`,
  category: null, deadline: null, first_seen: null, pinned: false, posted_on: '2026-12-01',
}));

async function openApp(page: Page) {
  // Vite 개발 서버의 registerSW는 빈 구현이다. 등록 콜백만 노출하고 앱의 업데이트·복원 경로는 그대로 탄다.
  await page.route(/virtual:pwa-register/, (route) => route.fulfill({
    contentType: 'text/javascript',
    body: 'export function registerSW(options) { window.testWorker = options; }',
  }));
  await page.route('**/notices.json', (route) => route.fulfill({ json: {
    version: 1, generated_at: '2026-12-01T00:00:00Z', sources: [source, { ...source, id: 'update-school', external: false }],
    notices: [...notices, ...notices.map((notice) => ({ ...notice, source_id: 'update-school', id: `update-school/${notice.article_no}` }))],
  } }));
  await page.route('**/notices/update-*/*.json', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await route.fulfill({ json: {
      version: 1, body_html: Array.from({ length: 65 }, (_, index) => `<p>공지 본문 ${index + 1}</p>`).join(''),
      attachments: [], images: [], body_status: 'ready',
    } });
  });
  await page.goto('/?tab=intern&api=sample/api/v1');
  await expect(page.locator(rows).first()).toBeVisible();
}

function setVisibility(page: Page, visibility: DocumentVisibilityState) {
  return page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visibility);
}

async function workerEvent(page: Page, name: 'onNeedRefresh' | 'onNeedReload') {
  await page.evaluate((event) => {
    (window as unknown as { testWorker: Record<string, () => void> }).testWorker[event]();
  }, name);
}

for (const event of ['onNeedRefresh', 'onNeedReload'] as const) {
  test(`${event} keeps a visible document and the first row in place`, async ({ page }) => {
    await openApp(page);
    const row = page.locator(rows).first();
    const before = (await row.boundingBox())!.y;
    const originalDocument = await page.evaluateHandle(() => document);
    let navigations = 0;
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1; });
    await workerEvent(page, event);
    await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트' })).toBeVisible();
    expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
    expect(navigations).toBe(0);
    expect((await row.boundingBox())!.y).toBe(before);
  });
}

test('a pending update applies after the reader backgrounds the app', async ({ page }) => {
  await openApp(page);
  await workerEvent(page, 'onNeedRefresh');
  await expect(page.locator('.update-bar')).toBeVisible();
  const updated = page.waitForEvent('load');
  await setVisibility(page, 'hidden');
  await updated;
  await expect(page.locator(rows).first()).toBeVisible();
  await expect(page).toHaveURL(/tab=intern/);
  await expect(page.locator('.update-bar')).toHaveCount(0);
});

test('a hidden document with an edited field keeps the draft after blur', async ({ page }) => {
  await openApp(page);
  const originalDocument = await page.evaluateHandle(() => document);
  await page.evaluate(() => {
    const draft = document.createElement('textarea');
    draft.setAttribute('aria-label', '임시 문의');
    document.body.prepend(draft);
  });
  const draft = page.getByRole('textbox', { name: '임시 문의' });
  await draft.fill('작성 중인 문장');
  await draft.blur();
  await setVisibility(page, 'hidden');
  await workerEvent(page, 'onNeedRefresh');
  await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트' })).toBeVisible();
  await expect(draft).toHaveValue('작성 중인 문장');
  expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
});

test('the update bar leaves the first row in place even near the phone list end with a push guide open', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'the phone uses window scroll and extra padding for the guide');
  await openApp(page);
  await page.evaluate(() => {
    Object.assign(document.querySelector('notice-app')!, { authUserId: 'test-account', profileStatus: 'unavailable', pushStatus: 'off' });
  });
  await expect(page.locator('.push-sheet')).toBeVisible();
  await page.getByRole('heading', { level: 1 }).click();
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  const row = page.locator(rows).first();
  const before = (await row.boundingBox())!.y;
  await workerEvent(page, 'onNeedRefresh');
  // 아래 시트가 열려 있는 동안은 알림 줄이 없고, 시트를 닫으면 그때 보인다(한 화면 한 질문).
  await expect(page.locator('.push-sheet')).toBeVisible();
  await expect(page.locator('.update-bar')).toBeHidden();
  expect((await row.boundingBox())!.y).toBe(before);
  await page.getByRole('button', { name: '다음에 할게요' }).click();
  await expect(page.locator('.push-sheet')).toHaveCount(0);
  await expect(page.locator('.update-bar')).toBeVisible();
  // 시트가 닫히면 시트용 아래 여백이 줄어 목록 끝에서는 스크롤이 당겨질 수 있어 행 위치는 비교하지 않는다.
});

test('the update bar never covers the last row when the list is scrolled to its end', async ({ page }, info) => {
  await openApp(page);
  const mobile = info.project.name === 'mobile';
  const scroller = mobile ? 'window' : '.list-pane';
  const toEnd = () => page.evaluate((target) => {
    if (target === 'window') scrollTo(0, document.documentElement.scrollHeight);
    else { const pane = document.querySelector(target)!; pane.scrollTop = pane.scrollHeight; }
  }, scroller);
  await toEnd();
  const last = page.locator(rows).last();
  await workerEvent(page, 'onNeedRefresh');
  await expect(page.locator('.update-bar')).toBeVisible();
  await toEnd();
  const bar = (await page.locator('.update-bar').boundingBox())!;
  const box = (await last.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
});

for (const background of [false, true]) {
  test(`${background ? 'background' : 'button'} update restores the current tab and both reading positions`, async ({ page }, info) => {
    const mobile = info.project.name === 'mobile';
    await openApp(page);
    await page.getByRole('searchbox', { name: '공지 검색' }).fill('시험 공고');
    const listTarget = mobile ? 'window' : '.list-pane';
    const detailTarget = mobile ? 'window' : '.detail-pane';
    const detail = page.locator(mobile ? '.reading' : '.detail-pane');
    const row = page.locator(rows).nth(26);
    const title = (await row.locator('.title').innerText()).trim();
    await row.scrollIntoViewIfNeeded();
    const listOffset = await page.evaluate((selector) => selector === 'window' ? scrollY : document.querySelector(selector)!.scrollTop, listTarget);
    expect(listOffset).toBeGreaterThan(100);
    await row.click();
    await expect(detail.locator('.rich')).toContainText('공지 본문 65');
    await page.evaluate((selector) => {
      if (selector === 'window') scrollTo(0, 550);
      else document.querySelector(selector)!.scrollTop = 550;
    }, detailTarget);
    await page.addInitScript(({ mobile }) => {
      const sample = () => {
        const reading = document.querySelector(mobile ? '.reading' : '.detail-pane');
        const title = reading?.querySelector('.detail-title');
        if (!title || getComputedStyle(title).visibility !== 'visible') { requestAnimationFrame(sample); return; }
        (window as unknown as { firstReadingOffset: number }).firstReadingOffset = mobile ? scrollY : reading!.scrollTop;
      };
      requestAnimationFrame(sample);
    }, { mobile });
    // BFCache로 외부 원문에서 돌아오면 이전 pagehide의 일반 스크롤 기록이 남을 수 있다.
    await page.evaluate(() => sessionStorage.setItem('scroll', JSON.stringify({ window: 40, '.detail-pane': 40 })));
    await workerEvent(page, 'onNeedRefresh');
    const updated = page.waitForEvent('load');
    if (background) await setVisibility(page, 'hidden');
    else await page.locator('.update-bar').getByRole('button', { name: '업데이트' }).click();
    await updated;
    await expect(detail.getByRole('heading', { name: title })).toBeVisible();
    await expect(detail.locator('.rich')).toContainText('공지 본문 65');
    const offset = await page.evaluate((selector) => selector === 'window' ? scrollY : document.querySelector(selector)!.scrollTop, detailTarget);
    expect(Math.abs(offset - 550)).toBeLessThanOrEqual(4);
    await expect.poll(() => page.evaluate(() => (window as unknown as { firstReadingOffset?: number }).firstReadingOffset)).toBe(offset);
    await expect(page).toHaveURL(/tab=intern/);
    if (mobile) await page.getByRole('button', { name: '목록으로' }).click();
    await expect(page.getByRole('searchbox', { name: '공지 검색' })).toHaveValue('시험 공고');
    await expect(row).toBeVisible();
    const restored = await page.evaluate((selector) => selector === 'window' ? scrollY : document.querySelector(selector)!.scrollTop, listTarget);
    expect(Math.abs(restored - listOffset)).toBeLessThanOrEqual(4);
  });
}

test('applying the update keeps the settings subsection and its Back entry', async ({ page }) => {
  await openApp(page);
  await page.getByRole('button', { name: '설정', exact: true }).click();
  await page.getByRole('link', { name: /관심 키워드/ }).click();
  const heading = page.getByRole('heading', { name: '관심 키워드', level: 1 });
  await expect(heading).toBeVisible();
  await workerEvent(page, 'onNeedRefresh');
  const updated = page.waitForEvent('load');
  await page.locator('.update-bar').getByRole('button', { name: '업데이트' }).click();
  await updated;
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/section=keywords/);
  await page.goBack();
  await expect(page.getByRole('heading', { name: '설정', exact: true, level: 1 })).toBeVisible();
});

for (const stage of ['lookup', 'activation'] as const) {
  test(`returning to the app during ${stage} never reloads the visible document`, async ({ page }) => {
    await openApp(page);
    await page.evaluate((stage) => {
      const testWindow = window as unknown as { releaseUpdate: () => void };
      const worker = new EventTarget();
      Object.defineProperty(navigator.serviceWorker, 'getRegistration', { configurable: true, value: () => {
        if (stage === 'lookup') return new Promise((resolve) => { testWindow.releaseUpdate = () => resolve(undefined); });
        return Promise.resolve({ waiting: Object.assign(worker, { state: 'installed', postMessage: () => {
          testWindow.releaseUpdate = () => { Object.assign(worker, { state: 'activated' }); worker.dispatchEvent(new Event('statechange')); };
        } }) });
      } });
    }, stage);
    const originalDocument = await page.evaluateHandle(() => document);
    await workerEvent(page, 'onNeedRefresh');
    await setVisibility(page, 'hidden');
    await expect.poll(() => page.evaluate(() => typeof (window as unknown as { releaseUpdate?: unknown }).releaseUpdate)).toBe('function');
    await setVisibility(page, 'visible');
    await page.evaluate(() => (window as unknown as { releaseUpdate: () => void }).releaseUpdate());
    await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트' })).toBeVisible();
    await workerEvent(page, 'onNeedReload'); // 다른 탭의 controlling도 다시 열면 안 된다.
    expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
  });
}

test('a silent update is deferred when screen persistence fails', async ({ page }) => {
  await openApp(page);
  const originalDocument = await page.evaluateHandle(() => document);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('storage blocked'); }; });
  await workerEvent(page, 'onNeedRefresh');
  await setVisibility(page, 'hidden');
  await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트' })).toBeVisible();
  expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
});

test('the update button also preserves the document if screen persistence fails', async ({ page }) => {
  await openApp(page);
  await page.locator(rows).nth(3).click();
  const originalDocument = await page.evaluateHandle(() => document);
  await page.evaluate(() => {
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'update-screen') throw new DOMException('storage blocked');
      originalSetItem.call(this, key, value);
    };
  });
  await workerEvent(page, 'onNeedRefresh');
  await page.locator('.update-bar').getByRole('button', { name: '업데이트' }).click();
  await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트' })).toBeVisible();
  expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
});

test('the tablet silent update cooldown prevents a second reload', async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => localStorage.setItem('silent-swap-at', String(Date.now())));
  const originalDocument = await page.evaluateHandle(() => document);
  await workerEvent(page, 'onNeedRefresh');
  await setVisibility(page, 'hidden');
  await expect(page.locator('.update-bar')).toBeVisible();
  expect(await originalDocument.evaluate((original) => original === document)).toBe(true);
});

test('an update keeps the list filters and the closed detail pane', async ({ page }, info) => {
  await openApp(page);
  await page.getByRole('searchbox', { name: '공지 검색' }).fill('시험 공고');
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { board: string; internSort: string; listChanged(): void };
    app.board = 'update-intern';
    app.internSort = 'deadline';
    app.listChanged();
  });
  await workerEvent(page, 'onNeedRefresh');
  const updated = page.waitForEvent('load');
  await page.locator('.update-bar').getByRole('button', { name: '업데이트' }).click();
  await updated;
  await expect(page.getByRole('searchbox', { name: '공지 검색' })).toHaveValue('시험 공고');
  const state = await page.locator('notice-app').evaluate((element) => {
    const app = element as unknown as { board: string; internSort: string; detailOpen: boolean };
    return { board: app.board, internSort: app.internSort, detailOpen: app.detailOpen };
  });
  expect(state).toEqual({ board: 'update-intern', internSort: 'deadline', detailOpen: false });
  if (info.project.name === 'desktop') await expect(page.locator('.detail-pane')).not.toBeVisible();
});

async function holdWorker(page: Page) {
  await page.evaluate(() => {
    const control = window as unknown as { expireUpdate: () => void; activateUpdate: () => void };
    const originalTimer = window.setTimeout;
    window.setTimeout = ((run: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 8000 && typeof run === 'function') control.expireUpdate = () => run(...args);
      return originalTimer(run, ms, ...args);
    }) as typeof window.setTimeout;
    const worker = Object.assign(new EventTarget(), { state: 'installed', postMessage() {} });
    const registration: { waiting: typeof worker | null } = { waiting: worker };
    Object.defineProperty(navigator.serviceWorker, 'getRegistration', { configurable: true, value: async () => registration });
    control.activateUpdate = () => {
      registration.waiting = null;
      worker.state = 'activated';
      worker.dispatchEvent(new Event('statechange'));
    };
  });
}

async function expireWorker(page: Page) {
  await expect.poll(() => page.evaluate(() => typeof (window as unknown as { expireUpdate?: unknown }).expireUpdate)).toBe('function');
  await page.evaluate(() => (window as unknown as { expireUpdate: () => void }).expireUpdate());
  await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트', exact: true })).toBeVisible();
}

for (const action of ['clear', 'submit']) {
  test(`a ${action === 'clear' ? 'cleared' : 'submitted'} draft permits the next background update`, async ({ page }) => {
    await openApp(page);
    await page.evaluate(() => {
      const draft = document.createElement('textarea'); draft.id = 'update-draft'; document.body.prepend(draft);
    });
    const draft = page.locator('#update-draft');
    await draft.fill('문의 초안'); await draft.blur();
    await workerEvent(page, 'onNeedRefresh');
    if (action === 'clear') { await draft.fill(''); await draft.blur(); }
    else await draft.evaluate((element) => element.remove());
    const updated = page.waitForEvent('load');
    await setVisibility(page, 'hidden'); await updated;
    await expect(page.locator(rows).first()).toBeVisible();
  });
}

for (const late of [false, true]) {
  test(`one update press survives scrolling and touching with ${late ? 'late' : 'immediate'} activation`, async ({ page }) => {
    await openApp(page); await holdWorker(page); await workerEvent(page, 'onNeedRefresh');
    await page.locator('.update-bar').getByRole('button', { name: '업데이트', exact: true }).click();
    await expect.poll(() => page.evaluate(() => typeof (window as unknown as { expireUpdate?: unknown }).expireUpdate)).toBe('function');
    await page.evaluate(() => {
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'click']) window.dispatchEvent(new Event(type));
      scrollBy(0, 30);
    });
    if (late) await expireWorker(page);
    const updated = page.waitForEvent('load');
    await page.evaluate(() => (window as unknown as { activateUpdate: () => void }).activateUpdate());
    if (late) await workerEvent(page, 'onNeedReload');
    await updated;
    await expect(page.locator(rows).first()).toBeVisible();
  });
}

for (const loss of ['input', 'focus', 'onboarding', 'dialog']) {
  test(`new ${loss} cancels a previous update press before late activation`, async ({ page }) => {
    await openApp(page); await holdWorker(page); await workerEvent(page, 'onNeedRefresh');
    const original = await page.evaluateHandle(() => document);
    await page.locator('.update-bar').getByRole('button', { name: '업데이트', exact: true }).click();
    await expireWorker(page);
    await page.evaluate(async (loss) => {
      const field = document.createElement(loss === 'dialog' ? 'dialog' : loss === 'onboarding' ? 'div' : 'textarea');
      if (loss === 'dialog') field.setAttribute('open', '');
      if (loss === 'onboarding') field.className = 'onb';
      document.body.prepend(field);
      if (loss === 'input') field.dispatchEvent(new Event('input', { bubbles: true }));
      if (loss === 'focus') field.focus();
      await Promise.resolve(); // allow the dialog/onboarding observer to revoke approval
      field.remove();
    }, loss);
    await page.evaluate(() => (window as unknown as { activateUpdate: () => void }).activateUpdate());
    await workerEvent(page, 'onNeedReload');
    await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트', exact: true })).toBeVisible();
    expect(await original.evaluate((before) => before === document)).toBe(true);
  });
}

for (const hidden of [false, true]) {
  test(`a missing chunk ${hidden ? 'reloads in background' : 'prompts the visible reader'} despite the cooldown`, async ({ page }) => {
    await openApp(page);
    await page.evaluate(() => localStorage.setItem('silent-swap-at', String(Date.now())));
    const original = await page.evaluateHandle(() => document);
    if (hidden) await setVisibility(page, 'hidden');
    const updated = hidden ? page.waitForEvent('load') : undefined;
    await page.evaluate(() => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true })));
    if (updated) { await updated; await expect(page.locator(rows).first()).toBeVisible(); }
    else {
      await expect(page.locator('.update-bar')).toBeVisible();
      expect(await original.evaluate((before) => before === document)).toBe(true);
      const backgrounded = page.waitForEvent('load');
      await setVisibility(page, 'hidden'); await backgrounded;
    }
  });
}

test('a failed background persistence can retry immediately without spending the cooldown', async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { prepareReload(): boolean; resumeUpdate(): void };
    const original = app.prepareReload.bind(app);
    app.resumeUpdate = () => { app.prepareReload = original; };
    app.prepareReload = () => false;
  });
  await workerEvent(page, 'onNeedRefresh'); await setVisibility(page, 'hidden');
  await expect(page.locator('.update-bar').getByRole('button', { name: '업데이트', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('silent-swap-at'))).toBeNull();
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as { resumeUpdate(): void }).resumeUpdate());
  const updated = page.waitForEvent('load');
  await workerEvent(page, 'onNeedReload'); await updated;
  expect(Number(await page.evaluate(() => localStorage.getItem('silent-swap-at')))).toBeGreaterThan(0);
});

test('an expired update screen never reopens an old notice on a normal refresh', async ({ page }) => {
  await openApp(page); await page.locator(rows).nth(3).click();
  await page.evaluate(() => {
    (document.querySelector('notice-app') as unknown as { prepareReload(): boolean }).prepareReload();
    const saved = JSON.parse(sessionStorage.getItem('update-screen')!);
    saved.savedAt = Date.now() - 6 * 60_000;
    saved.screen.query = 'stale update draft';
    sessionStorage.setItem('update-screen', JSON.stringify(saved));
    // 직접 새로고침은 떠나는 순간 새로 저장하므로, 만료 저장분만 시험하려면 새 저장을 막는다.
    (document.querySelector('notice-app') as unknown as { prepareReload(): boolean }).prepareReload = () => false;
  });
  await page.reload();
  await expect(page.locator(rows).first()).toBeVisible();
  await expect(page.getByRole('searchbox', { name: '공지 검색' })).toHaveValue('');
  await expect(page.locator('.reading')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('update-screen'))).toBeNull();
});

test('a direct browser reload keeps the opened notice and its reading position', async ({ page }) => {
  await openApp(page);
  await page.locator(rows).nth(4).click();
  await expect(page.locator('.detail-title')).toContainText('업데이트 시험 공고 5');
  const scroll = async () => page.evaluate(() => Math.round(Math.max(scrollY, document.querySelector('.detail-pane')?.scrollTop ?? 0)));
  await expect(page.locator('.reading, .detail-pane').getByText('공지 본문 60')).toBeAttached();
  await page.mouse.move(200, 400);
  await page.mouse.wheel(0, 400);
  await page.locator('.detail-pane').evaluate((pane) => pane.scrollTo(0, 300)).catch(() => {});
  await expect.poll(scroll).toBeGreaterThan(100);
  const before = await scroll();
  await page.reload();
  await expect(page.locator('.detail-title')).toContainText('업데이트 시험 공고 5');
  await expect.poll(scroll).toBeGreaterThan(before - 6);
});
