import { test, expect, type Locator, type Page } from '@playwright/test';

type App = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

type Role = 'writer' | 'operator' | null;

// 서버 없이 컨트롤러와 화면의 실제 연결을 본다. 서버 대신 메모리 가짜를 끼운다.
async function setup(page: Page, options: { other?: boolean; viewerRole?: Role; hasOperator?: boolean } = {}) {
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.locator('notice-rows-screen a.row').first().click();
  await page.evaluate(({ other, viewerRole, hasOperator }) => {
    const app = document.querySelector('notice-app') as unknown as App;
    const db = { comments: [] as any[], reports: [] as string[], reads: 0 };
    if (other) db.comments.push({ id: 'other', body: '면접은 언제인가요?', mine: false });
    (window as unknown as { qdb: typeof db }).qdb = db;
    app.controller.qeApiOverride = {
      listComments: async () => { db.reads++; return { open: true, viewerRole: viewerRole ?? null, hasOperator: !!hasOperator, comments: db.comments.map((c) => ({ id: c.id, parentId: c.parentId ?? null, body: c.body, anonNo: c.role ? null : 1, role: c.role ?? null, createdAt: '', mine: c.mine ?? true, hidden: false, detached: !!c.detached })) }; },
      createComment: async (_n: string, body: string, parentId?: string) => { db.comments.push({ id: `c${db.comments.length + 1}`, body, parentId, role: viewerRole ?? null }); return 'x'; },
      editComment: async (id: string, body: string) => { db.comments.find((c) => c.id === id).body = body; },
      deletePost: async (id: string) => { db.comments = db.comments.filter((c) => c.id !== id); },
      report: async (id: string) => { db.reports.push(id); },
      blockAuthor: async () => { db.comments = db.comments.filter((c) => c.mine !== false); return 'block'; },
      listBlocks: async () => [],
      unblock: async () => {},
    };
    app.profileStatus = 'unavailable'; app.authUserId = 'account-a'; app.onboardingDismissed = true;
    app.subscriptions = app.sources.map((s: { id: string }) => s.id); app.subscriptionsLoading = false;
  }, options);
  await page.waitForTimeout(600);
}

const sectionOf = (page: Page) => page.getByRole('region', { name: /^댓글/ });
const openSection = async (page: Page) => { const section = sectionOf(page); await section.getByRole('button', { name: /^댓글/ }).click(); return section; };
/** 맨 아래 새 댓글 칸에 쓰고 등록한다. */
async function post(section: Locator, body: string) {
  const form = section.getByRole('form', { name: '댓글 남기기' });
  await form.getByRole('textbox', { name: '댓글' }).fill(body);
  await form.getByRole('button', { name: '등록' }).click();
}

test('write, reply, edit and delete with one input and a 등록 button', async ({ page }) => {
  await setup(page);
  await expect(page.locator('section.qe')).toHaveCount(1);   // 상세에는 구역이 하나만 그려진다
  const section = sectionOf(page);
  const head = section.getByRole('button', { name: /^댓글/ });
  await expect(head).toHaveAttribute('aria-expanded', 'false');   // 기본은 접힌 한 줄
  await expect(head).toHaveText('댓글 0');
  expect((await head.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await head.click();
  await expect(section.getByRole('textbox')).toHaveCount(1);
  await expect(section.getByText(/후기|질문|별점|운영진|표시돼요/)).toHaveCount(0);
  const form = section.getByRole('form', { name: '댓글 남기기' });
  await expect(form.getByRole('textbox')).toHaveAttribute('placeholder', '익명으로 댓글을 남겨 보세요');
  await expect(form.getByRole('button', { name: '등록' })).toBeDisabled();
  expect((await form.getByRole('button', { name: '등록' }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await post(section, '서류는 언제까지 내나요?');
  await expect(section.getByRole('listitem').filter({ hasText: '서류는' })).toContainText('익명 1');
  await expect(form.getByRole('textbox')).toHaveValue('');
  await expect(head).toHaveText('댓글 1');

  const item = section.getByRole('listitem').filter({ hasText: '서류는' });
  await item.getByRole('button', { name: '답글 달기' }).click();
  await item.getByRole('textbox', { name: '답글' }).fill('금요일까지예요');
  await item.getByRole('form', { name: '답글 남기기' }).getByRole('button', { name: '등록' }).click();
  await expect(section.getByText('금요일까지예요')).toBeVisible();
  await expect(head).toHaveText('댓글 2');

  const reply = section.getByRole('list', { name: '답글' }).getByRole('listitem').filter({ hasText: '금요일' });
  await reply.getByRole('button', { name: '더 보기 메뉴' }).click();
  await reply.getByRole('button', { name: '고치기' }).click();
  await section.getByRole('textbox', { name: '답글 수정' }).fill('목요일까지예요');
  await section.getByRole('button', { name: '수정 완료' }).click();
  await expect(section.getByText('목요일까지예요')).toBeVisible();

  const edited = section.getByRole('list', { name: '답글' }).getByRole('listitem').filter({ hasText: '목요일' });
  await edited.getByRole('button', { name: '더 보기 메뉴' }).click();
  await edited.getByRole('button', { name: '지우기' }).click();
  await expect(edited.getByText('이 답글을 지울까요?')).toBeVisible();
  await edited.getByRole('group', { name: '지우기' }).getByRole('button', { name: '지우기' }).click();
  await expect(section.getByText('목요일까지예요')).toHaveCount(0);
  await expect(head).toHaveText('댓글 1');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('nothing overflows at 360px, even with a long unbroken comment', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await setup(page);
  const section = await openSection(page);
  await post(section, '가'.repeat(400));
  await expect(section.getByRole('listitem')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const box = (await section.getByRole('listitem').boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(360);
});

test('club posts tell the writer how they appear, and mention operators only when there are some', async ({ page }) => {
  await setup(page, { viewerRole: 'writer', hasOperator: true });
  const section = await openSection(page);
  await expect(section.getByText('댓글은 로그인한 사람 모두와 앱 관리자가 볼 수 있어요')).toBeVisible();
  const form = section.getByRole('form', { name: '댓글 남기기' });
  await expect(form.getByText('글쓴이로 표시돼요')).toBeVisible();   // 쓰기 전에 알린다
  await post(section, '제가 올렸어요');
  const item = section.getByRole('listitem').filter({ hasText: '제가 올렸어요' });
  await expect(item).toContainText('글쓴이');
  await item.getByRole('button', { name: '답글 달기' }).click();
  await expect(item.getByRole('form', { name: '답글 남기기' }).getByText('글쓴이로 표시돼요')).toBeVisible();
});

test('report takes three clicks from the card menu and block hides the author', async ({ page }) => {
  await setup(page, { other: true });
  await page.getByRole('button', { name: '댓글 1' }).click();
  const card = page.getByRole('listitem').filter({ hasText: '면접은 언제인가요?' });
  const more = card.getByRole('button', { name: '더 보기 메뉴' });
  const box = (await more.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  const reports = () => page.evaluate(() => (window as unknown as { qdb: { reports: string[] } }).qdb.reports);
  await more.click();
  await card.getByRole('button', { name: '신고하기' }).click();
  const confirmation = card.getByRole('group', { name: '신고하기' });
  await expect(confirmation.getByText('이 댓글을 신고할까요?')).toBeVisible();
  expect(await reports()).toEqual([]);
  await confirmation.getByRole('button', { name: '신고하기' }).click();
  await expect.poll(reports).toEqual(['other']);
  await more.click();
  await card.getByRole('button', { name: '차단하기' }).click();
  await expect(card.getByText('이 공지에서 이 작성자를 차단할까요?')).toBeVisible();
  await card.getByRole('group', { name: '차단하기' }).getByRole('button', { name: '차단하기' }).click();
  await expect(card).toHaveCount(0);
});

test('a failed post keeps what was typed', async ({ page }) => {
  await setup(page);
  const section = await openSection(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    app.qeApiOverride.createComment = async () => { throw new Error('qe_rate_limited'); };
  });
  await post(section, '세 번째 댓글');
  await expect(page.getByText('너무 빨라요. 잠시 뒤에 다시 해 주세요')).toBeVisible();
  await expect(section.getByRole('textbox', { name: '댓글' })).toHaveValue('세 번째 댓글');
});

test('blocked authors can be listed and unblocked from settings', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    let blocked = [{ id: 'block-one', createdAt: '2026-11-20T03:00:00Z' }];
    app.qeApiOverride.listBlocks = async () => blocked;
    app.qeApiOverride.unblock = async (id: string) => { blocked = blocked.filter((item) => item.id !== id); };
    app.openSettings('blocks');
  });
  await expect(page).toHaveURL(/section=blocks/);
  const pageBody = page.locator('platform-settings-screen');
  await expect(pageBody.getByText('차단한 작성자 1')).toBeVisible();
  await expect(pageBody.getByText('2026년 11월 20일')).toBeVisible();
  // 공통 Setting 배치 그대로: 1280px 미만은 날짜 아래 왼쪽, 1280px 이상은 같은 줄 오른쪽 끝.
  const unblock = pageBody.getByRole('button', { name: '차단 해제: 차단한 작성자 1' });
  const nameBox = (await pageBody.getByText('차단한 작성자 1', { exact: true }).boundingBox())!;
  const dateBox = (await pageBody.getByText('2026년 11월 20일').boundingBox())!;
  const buttonBox = (await unblock.boundingBox())!;
  if ((page.viewportSize()?.width ?? 0) >= 1280) {
    expect(buttonBox.x).toBeGreaterThan(dateBox.x + dateBox.width);
    expect(buttonBox.y).toBeLessThan(dateBox.y + dateBox.height);
  } else {
    expect(buttonBox.y).toBeGreaterThanOrEqual(dateBox.y + dateBox.height);
    expect(Math.abs(buttonBox.x - nameBox.x)).toBeLessThanOrEqual(1);
  }
  await unblock.click();
  await expect(pageBody.getByText('차단한 작성자가 없어요')).toBeVisible();
  await expect(pageBody.getByText('차단은 그 공지에서만, 운영진은 그 동아리에서만 적용돼요')).toHaveCount(0);
});

test('reopening settings waits for an in-flight unblock', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    let blocked = [{ id: 'block-one', createdAt: '2026-11-20T03:00:00Z' }];
    app.qeApiOverride.listBlocks = async () => blocked;
    app.qeApiOverride.unblock = () => new Promise<void>((resolve) => {
      app.finishUnblock = () => { blocked = []; resolve(); };
    });
    app.openSettingsHome();
  });
  const settings = page.locator('platform-settings-screen');
  const manageLink = settings.getByRole('link', { name: /차단 관리/ });
  await manageLink.click();
  await settings.getByRole('button', { name: '차단 해제' }).click();
  await page.getByRole('button', { name: '설정으로 돌아가기' }).click();
  await manageLink.click();
  await expect(settings.getByText('불러오고 있어요')).toBeVisible();
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as App).controller.finishUnblock());
  await expect(settings.getByText('차단한 작성자가 없어요')).toBeVisible();
});

test('a failed edit preserves the input and can be retried', async ({ page }) => {
  await setup(page);
  const section = await openSection(page);
  await post(section, '원래 댓글');
  await expect(section.getByText('원래 댓글')).toBeVisible();
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    const db = (window as unknown as { qdb: { comments: { body: string }[] } }).qdb;
    const listComments = app.qeApiOverride.listComments;
    let failed = false;
    app.qeApiOverride.listComments = () => failed ? Promise.reject(new Error('read failed')) : listComments();
    app.qeApiOverride.editComment = (_id: string, body: string) => {
      if (failed) { db.comments[0].body = body; failed = false; return Promise.resolve(); }
      return new Promise<void>((_resolve, reject) => { app.failEdit = () => { failed = true; reject(new Error('write failed')); }; });
    };
  });
  await section.getByRole('button', { name: '더 보기 메뉴' }).click();
  await section.getByRole('button', { name: '고치기' }).click();
  const input = section.getByRole('textbox', { name: '댓글 수정' });
  const submit = section.getByRole('button', { name: '수정 완료' });
  await input.fill('입력한 수정 내용');
  await submit.click();
  await expect(input).toBeDisabled();
  await page.evaluate(() => (document.querySelector('notice-app') as unknown as App).controller.failEdit());
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue('입력한 수정 내용');
  await submit.click();
  await expect(section.getByText('입력한 수정 내용', { exact: true })).toBeVisible();
});

test('a late block list from the previous account is discarded', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    app.qeApiOverride.listBlocks = async ({ signal }: { signal: AbortSignal }) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (signal.aborted) throw new Error('account changed');
      return [{ id: 'old', createdAt: '2026-11-20T03:00:00Z' }];
    };
    app.openSettings('blocks');
  });
  await expect(page.locator('platform-settings-screen').getByText('불러오고 있어요')).toBeVisible();
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    app.advanceAccountEpoch(); app.authUserId = 'account-b';
    app.qeApiOverride.listBlocks = async () => [];
    app.requestUpdate();
  });
  await expect(page.locator('platform-settings-screen').getByText('차단한 작성자가 없어요')).toBeVisible();
  await page.waitForTimeout(900);
  await expect(page.locator('platform-settings-screen').getByText('차단한 작성자 1')).toHaveCount(0);
});

test('stale comment models cannot mutate after an account or epoch change, and the form remounts', async ({ page }) => {
  await setup(page);
  const section = await openSection(page);
  await section.getByRole('textbox', { name: '댓글' }).fill('계정 A의 글');
  const result = await page.evaluate(async () => {
    const controller = (document.querySelector('notice-app') as unknown as App).controller;
    const id = controller.openedId ?? controller.selectedId;
    const old = controller.questionsModel({ id });
    let calls = 0;
    const mutate = async () => { calls++; return 'new-id'; };
    Object.assign(controller.qeApiOverride, { createComment: mutate, editComment: mutate, deletePost: mutate, report: mutate, blockAuthor: mutate, unblock: mutate });
    const oldBlocks = controller.questionBlocksModel();
    const writes = () => Promise.all([old.write('댓글'), old.edit('p', '수정'), old.remove('p'), old.report('p'), old.block('p'), oldBlocks.unblock('b')]);
    controller.subscriptionsEpoch++;
    const changedEpoch = await writes();
    controller.subscriptionsEpoch--;
    controller.authUserId = 'account-b';
    const changedUser = await writes();
    controller.requestUpdate();
    return { calls, changedEpoch, changedUser };
  });
  expect(result).toEqual({ calls: 0, changedEpoch: Array(6).fill(false), changedUser: Array(6).fill(false) });
  await expect(section.getByRole('button', { name: /^댓글/ })).toHaveAttribute('aria-expanded', 'false');
  await expect(section.getByRole('textbox')).toHaveCount(0);
});

test('a late comment list from the previous account is never shown', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    const id = app.openedId ?? app.selectedId;
    let finish!: (data: unknown) => void;
    app.qeApiOverride.listComments = () => new Promise((resolve) => { finish = resolve; });
    void app.loadQuestions(id);
    app.advanceAccountEpoch(); app.authUserId = 'account-b';
    app.qeApiOverride.listComments = async () => ({ open: true, viewerRole: null, hasOperator: false, comments: [] });
    app.requestUpdate();
    finish({ open: true, viewerRole: 'writer', hasOperator: true, comments: [{ id: 'old', parentId: null, body: '계정 A의 댓글', anonNo: 1, role: null, createdAt: '', mine: true, hidden: false, detached: false }] });
  });
  const section = await openSection(page);
  await expect(section.getByRole('textbox', { name: '댓글' })).toBeVisible();
  await expect(section.getByText(/계정 A의 댓글|글쓴이로|운영진/)).toHaveCount(0);
});

test('the shared account epoch reset clears an in-flight comment write and discards its completion', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const controller = (document.querySelector('notice-app') as unknown as App).controller;
    const id = controller.openedId ?? controller.selectedId;
    let finish!: (id: string) => void;
    const response = new Promise<string>((resolve) => { finish = resolve; });
    let signal: AbortSignal | undefined;
    controller.qeApiOverride.createComment = (_id: string, _body: string, _parent: string | undefined, guard: { signal: AbortSignal }) => {
      signal = guard.signal;
      return response;
    };
    const pending = controller.questionsModel({ id }).write('댓글');
    const busyBefore = controller.qeBusy;
    const epochBefore = controller.subscriptionsEpoch;
    controller.advanceAccountEpoch();
    const reset = [controller.subscriptionsEpoch - epochBefore, controller.qeBusy, controller.qeBusyCount, controller.qeState.noticeId, signal?.aborted];
    finish('new-id');
    return { busyBefore, reset, result: await pending, busyAfter: controller.qeBusy, countAfter: controller.qeBusyCount };
  });
  expect(result).toEqual({ busyBefore: true, reset: [1, false, 0, null, true], result: false, busyAfter: false, countAfter: 0 });
});

test('a web build ahead of the database hides the comment section', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const controller = (document.querySelector('notice-app') as unknown as App).controller;
    controller.qeApiOverride.listComments = async () => { throw { code: 'PGRST202' }; };
    controller.loadQuestions('next-notice');
  });
  await expect(sectionOf(page)).toHaveCount(0);
});

test('a detached reply appears below the unavailable-comment message and has no reply button', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    (window as unknown as { qdb: { comments: unknown[] } }).qdb.comments.push({ id: 'detached', body: '남아 있는 답글', detached: true });
  });
  const section = await openSection(page);
  await page.evaluate(() => {
    const controller = (document.querySelector('notice-app') as unknown as App).controller;
    controller.loadQuestions(controller.openedId ?? controller.selectedId);
  });
  const replies = section.getByRole('list', { name: '답글' });
  await expect(replies).toContainText('남아 있는 답글');
  await expect(replies.locator('xpath=preceding-sibling::p')).toHaveText('원래 댓글을 볼 수 없어요');
  await expect(section.getByRole('button', { name: '답글 달기' })).toHaveCount(0);
});

test('an ended operator only gets 지우기 on an 운영진 comment', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    (window as unknown as { qdb: { comments: unknown[] } }).qdb.comments.push({ id: 'op', body: '예전 안내', role: 'operator' });
  });
  const section = await openSection(page);
  await page.evaluate(() => {
    const controller = (document.querySelector('notice-app') as unknown as App).controller;
    controller.loadQuestions(controller.openedId ?? controller.selectedId);
  });
  await section.getByRole('listitem').filter({ hasText: '예전 안내' }).getByRole('button', { name: '더 보기 메뉴' }).click();
  await expect(section.getByRole('button', { name: '지우기' })).toBeVisible();
  await expect(section.getByRole('button', { name: '고치기' })).toHaveCount(0);
});

/** 연결이 끊긴 것처럼 쓰기와 읽기를 모두 실패시킨다. */
const goOffline = (page: Page) => page.evaluate(() => {
  const api = (document.querySelector('notice-app') as unknown as App).controller.qeApiOverride;
  const db = (window as unknown as { qdb: { reads: number } }).qdb;
  const fail = async () => { throw { message: 'TypeError: Failed to fetch', code: '' }; };
  api.listComments = async () => { db.reads++; return fail(); };
  api.createComment = fail;
  api.editComment = fail;
});
const reads = (page: Page) => page.evaluate(() => (window as unknown as { qdb: { reads: number } }).qdb.reads);

test('offline: a comment, a reply and an edit keep their input, and nothing is read again', async ({ page }) => {
  await setup(page);
  const section = await openSection(page);
  await post(section, '먼저 쓴 댓글');
  const item = section.getByRole('listitem').filter({ hasText: '먼저 쓴 댓글' });
  await expect(item).toBeVisible();
  await goOffline(page);
  const before = await reads(page);
  await post(section, '새 댓글 초안');
  await expect(page.getByText('잠시 뒤에 다시 시도해 주세요')).toBeVisible();
  await expect(section.getByRole('form', { name: '댓글 남기기' }).getByRole('textbox')).toHaveValue('새 댓글 초안');
  await item.getByRole('button', { name: '답글 달기' }).click();
  await item.getByRole('textbox', { name: '답글' }).fill('답글 초안');
  await item.getByRole('form', { name: '답글 남기기' }).getByRole('button', { name: '등록' }).click();
  await expect(item.getByRole('textbox', { name: '답글' })).toHaveValue('답글 초안');
  await item.getByRole('button', { name: '닫기' }).click();
  await item.getByRole('button', { name: '더 보기 메뉴' }).click();
  await item.getByRole('button', { name: '고치기' }).click();
  await section.getByRole('textbox', { name: '댓글 수정' }).fill('고친 초안');
  await section.getByRole('button', { name: '수정 완료' }).click();
  await expect(section.getByRole('textbox', { name: '댓글 수정' })).toHaveValue('고친 초안');
  expect(await reads(page)).toBe(before);
});

test('a failed re-read keeps the loaded comments and the typed text', async ({ page }) => {
  await setup(page, { other: true });
  const section = await openSection(page);
  await section.getByRole('textbox', { name: '댓글' }).fill('남겨 둘 글');
  await goOffline(page);
  await page.evaluate(() => {
    const controller = (document.querySelector('notice-app') as unknown as App).controller;
    controller.loadQuestions(controller.openedId ?? controller.selectedId);
  });
  await expect(section.getByText('면접은 언제인가요?')).toBeVisible();
  await expect(section.getByRole('textbox', { name: '댓글' })).toHaveValue('남겨 둘 글');
});

test('a label that appeared meanwhile is announced first, and the same text goes on the next press', async ({ page }) => {
  await setup(page);
  const section = await openSection(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    const api = app.qeApiOverride, list = api.listComments, create = api.createComment;
    const shown: unknown[] = [];
    app.shownRoles = shown;
    api.createComment = async (...args: unknown[]) => {
      shown.push(args[4]);
      if (args[4] !== 'operator') throw { message: 'qe_role_changed', code: 'P0001' };
      return create(args[0], args[1], args[2]);
    };
    api.listComments = async () => ({ ...await list(), viewerRole: shown.length ? 'operator' : null });
  });
  await post(section, '모임은 수요일이에요');
  const form = section.getByRole('form', { name: '댓글 남기기' });
  await expect(form.getByText('운영진으로 표시돼요')).toBeVisible();
  await expect(form.getByRole('textbox')).toHaveValue('모임은 수요일이에요');
  await form.getByRole('button', { name: '등록' }).click();
  await expect(form.getByRole('textbox')).toHaveValue('');
  expect(await page.evaluate(() => (document.querySelector('notice-app') as unknown as App).controller.shownRoles)).toEqual([null, 'operator']);
});

test('a removed comment leaves a nameless place above other replies', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    app.qeApiOverride.listComments = async () => ({ open: true, viewerRole: null, hasOperator: false, comments: [
      { id: 'gone', parentId: null, body: '', anonNo: null, role: null, createdAt: '', mine: false, hidden: false, detached: false, removed: 'deleted' },
      { id: 'r', parentId: 'gone', body: '남의 답글', anonNo: 2, role: null, createdAt: '', mine: false, hidden: false, detached: false },
    ] });
    app.loadQuestions(app.openedId ?? app.selectedId);
  });
  const section = sectionOf(page);
  await expect(section.getByRole('button', { name: '댓글 1', exact: true })).toBeVisible();
  await section.getByRole('button', { name: /^댓글/ }).click();
  await expect(section.getByText('지운 댓글이에요')).toBeVisible();
  await expect(section.getByRole('list', { name: '답글' })).toContainText('남의 답글');
  await expect(section.getByText(/익명 1/)).toHaveCount(0);
  await expect(section.getByRole('button', { name: '답글 달기' })).toHaveCount(0);
  await expect(section.getByRole('button', { name: '더 보기 메뉴' })).toHaveCount(1);   // 답글의 것만
});

test('a blocked row says where it applies', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = (document.querySelector('notice-app') as unknown as App).controller;
    app.qeApiOverride.listBlocks = async () => [{ id: 'b', createdAt: '2026-11-20T03:00:00Z', label: '패거리' }];
    app.openSettings('blocks');
  });
  await expect(page.locator('platform-settings-screen').getByText('패거리 · 차단한 날 · 2026년 11월 20일')).toBeVisible();
});

test('review drafts left by the removed screen are cleared on start', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { localStorage.setItem('qe-draft:account-a:school/1', '{"body":"예전 초안"}'); localStorage.setItem('keep-me', '1'); });
  await page.reload();
  await page.locator('notice-rows-screen a.row').first().waitFor();
  expect(await page.evaluate(() => [localStorage.getItem('qe-draft:account-a:school/1'), localStorage.getItem('keep-me')])).toEqual([null, '1']);
});
