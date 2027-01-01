import { expect, test, type Page } from '@playwright/test';

// 설정의 모집 공고 올리기, 동아리·학회 탭의 내가 올린 글 내리기, 남의 글 신고하기. 서버 호출은 앱 메서드를 바꿔 기록한다.
type AppHandle = Record<string, unknown>;
const SOURCES = [{ id: 'club-campus', name: '동아리·학회', url: 'https://skku-notice-platform.pages.dev/?club=campus', club: true }];
const post = (n: number, title: string) => ({
  id: `club-campus/${n}`, article_no: String(n), title, category: '중앙동아리', deadline: '2099-12-31T14:59:00+00:00', source_id: 'club-campus',
  url: `https://blog.naver.com/club${n}/${n}`, posted_on: '2026-12-20', pinned: false, first_seen: '2026-12-20T09:00:00+09:00',
});
const NOTICES = [post(9201, '[시험동아리] 내가 올린 모집'), post(9202, '[시험동아리] 남이 올린 모집')];
const DEADLINE = new Date(Date.now() + 9 * 3600_000 + 30 * 86_400_000).toISOString().slice(0, 10);
const SCHOOL = ['skku-notice01', 'cse-notice'];

// 끝난 뒤에 도착한 가로채기 요청(route.fetch)이 시험 밖 오류가 되지 않게 한다.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

async function setup(page: Page) {
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES);
    data.notices.push(...NOTICES);
    await route.fulfill({ response: res, json: data });
  });
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: { version: 1, id: 'club', summary: null, body: '모집합니다', body_html: '<p>모집합니다</p>', attachments: [] } }));
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.evaluate(({ school, template }) => {
    const app = document.querySelector('notice-app') as unknown as AppHandle & { calls: unknown[][] };
    const w = window as unknown as { calls: unknown[][] };
    w.calls = [];
    app.settingsReady = () => true;
    Object.assign(app, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: true, subscriptions: [...school, 'club-campus'], subscriptionsLoading: false, subscriptionsError: '',
      clubMine: new Set(['club-campus/9201']), clubNames: [{ name: '시험동아리', kind: 'central' }] });
    // 서버 대신: 올리기는 목록에 글을 더하고 앱의 마무리(창 닫기 → 올린 글 열기)를 그대로 탄다.
    app.submitClub = (form: { title: string; name: string }) => {
      w.calls.push(['submit', form]);
      const id = 'club-campus/9300';
      const c = (app as unknown as { controller: Record<string, unknown> & { notices: Record<string, unknown>[]; finishClubForm(all: boolean): void } }).controller;
      // 제목을 직접 적지 않으면 서버가 자동 제목을 붙인다.
      c.notices = [{ ...template, title: form.title || `${form.name} 부원 모집` }, ...c.notices];
      c.refresh = () => Promise.resolve();
      c.clubMine = new Set([...(c.clubMine as Set<string>), id]);
      c.clubPosted = id;
      c.finishClubForm(true);
      return Promise.resolve({ ok: true, noticeId: id });
    };
    app.withdrawClub = (id: string) => { w.calls.push(['withdraw', id]); return Promise.resolve(); };
    app.reportClub = (id: string) => { w.calls.push(['report', id]); return Promise.resolve(); };
  }, { school: SCHOOL, template: post(9300, '') });
  await page.getByRole('button', { name: /^동아리·학회/ }).first().click();
}
// 동아리·학회 탭(setup이 열어 둔다)의 "모집 공고 올리기" 한 번. 목록 위 안내 줄의 [올리기]도 같은 이름이라 앞의 것(제목·도구 줄)을 누른다.
const postButton = (page: Page) => page.getByRole('button', { name: '모집 공고 올리기', exact: true }).locator('visible=true').first();
const openForm = (page: Page) => postButton(page).click();
const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls);

test('모집 공고 올리기: 탭 → 올리기 단추 → 입력 → 올리기 → 내 글 상세', async ({ page }) => {
  await setup(page);
  await expect(postButton(page)).toHaveCount(1);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  // 창이 화면보다 길어도 단추 줄은 처음부터 보인다.
  await expect(sheet.getByRole('button', { name: '올리기' })).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByRole('button', { name: '닫기' })).toBeInViewport({ ratio: 1 });
  // 칸 순서: 제목 → 고르는 정보 → 본문 → 사진.
  const order = await sheet.locator('input:not([type=file]):not([type=hidden]), textarea, [role=radiogroup], [role=switch], [role=group][aria-label="사진"]').evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('aria-label') ?? node.closest('label')?.childNodes[0]?.textContent?.trim() ?? node.textContent?.trim()));
  expect(order).toEqual(['제목', '동아리 이름', '분류', '상시 모집', '마감일', '본문', '사진', '지원 링크 (선택)', '인스타그램 게시물 링크 (선택)']);
  await expect(sheet.getByLabel('한 줄 소개 (선택)')).toHaveCount(0);
  // 빈 채로 올리면 고칠 곳이 안내되고 서버로 가지 않는다.
  await sheet.getByRole('button', { name: '올리기' }).click();
  for (const text of ['제목을', '동아리 이름', '마감일', '본문']) await expect(sheet.getByRole('alert').filter({ hasText: text })).toBeVisible();
  expect(await calls(page)).toEqual([]);
  // 이름을 적으면 제목이 채워지고, 고친 제목은 덮어쓰지 않는다.
  const title = sheet.getByRole('textbox', { name: /^제목/ });
  await sheet.getByLabel('동아리 이름').fill('시험동아리');
  await expect(title).toHaveValue('시험동아리 부원 모집');
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await expect(title).toHaveValue('시험동아리 상시 모집');
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await title.fill('함께할 봄 신입 모집');
  await sheet.getByLabel('동아리 이름').fill('시험동아리2');
  await expect(title).toHaveValue('함께할 봄 신입 모집');
  await sheet.getByRole('radio', { name: '학회' }).click();
  await sheet.getByLabel('마감일').fill(DEADLINE);
  // 허용하지 않은 링크는 거절한다.
  await sheet.getByLabel('지원 링크 (선택)').fill('https://naver.me/abc');
  await sheet.getByLabel('인스타그램 게시물 링크 (선택)').fill('https://instagram.com/p/Cabc123/');
  await sheet.getByRole('textbox', { name: /^본문/ }).fill('함께 공부합니다');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert').filter({ hasText: '폼' })).toBeVisible();
  await expect(sheet.getByRole('alert').filter({ hasText: 'instagram.com/p' })).toBeVisible();
  expect(await calls(page)).toEqual([]);
  // 고치면 올라가고, 토스트와 함께 올린 글의 상세가 열린다.
  await sheet.getByLabel('지원 링크 (선택)').fill('https://forms.gle/abc123');
  await sheet.getByLabel('인스타그램 게시물 링크 (선택)').fill('https://www.instagram.com/p/Cabc123/');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(page.locator('.toast')).toContainText('올렸습니다');
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('notice-detail-screen h1, notice-detail-screen h2').filter({ hasText: '함께할 봄 신입 모집' }).locator('visible=true').first()).toBeVisible();
  expect(await calls(page)).toEqual([['submit', { title: '함께할 봄 신입 모집', name: '시험동아리2', category: 'academic', deadline: DEADLINE, alwaysOpen: false,
    applyUrl: 'https://forms.gle/abc123', instagramUrl: 'https://www.instagram.com/p/Cabc123/', body: '함께 공부합니다' }]]);
});

test('키보드로 올리고, 선택 모드에서는 단추가 없고, 목록이 비어도 올릴 수 있다', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: '선택', exact: true }).locator('visible=true').click();
  // 사이드바의 올리기(PC)는 고르는 중에도 제자리다. 도구 줄에는 없다.
  await expect(page.locator('main').getByRole('button', { name: '모집 공고 올리기', exact: true }).locator('visible=true')).toHaveCount(0);
  await page.getByRole('button', { name: '선택 끝내기' }).click();
  await postButton(page).focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { controller: { notices: { source_id: string }[]; requestUpdate(): void } };
    app.controller.notices = app.controller.notices.filter((n) => n.source_id !== 'club-campus');
    app.controller.requestUpdate();
  });
  const empty = page.locator('.empty').filter({ hasText: '지금 모집 중인 동아리·학회가 없습니다' });
  await empty.getByRole('button', { name: '모집 공고 올리기' }).focus();
  await page.keyboard.press('Enter');
  await expect(sheet).toBeVisible();
  await sheet.getByLabel('동아리 이름').focus();
  await page.keyboard.type('키보드동아리');
  await sheet.getByRole('switch', { name: '상시 모집' }).focus();
  await page.keyboard.press('Space');
  await sheet.getByRole('textbox', { name: /^본문/ }).focus();
  await page.keyboard.type('모입니다');
  await sheet.getByRole('button', { name: '올리기' }).focus();
  await page.keyboard.press('Enter');
  await expect(sheet).toHaveCount(0);
  expect((await calls(page)).map((call) => call[0])).toEqual(['submit']);
});

test('승인된 운영진: 같은 단추에서 자기 동아리가 미리 골라지고 공식 공고로 올라간다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as { controller: Record<string, unknown> };
    const w = window as unknown as { calls: unknown[][] };
    app.controller.submitOfficialClub = (id: number, form: unknown) => { w.calls.push(['official', id, form]); app.controller.clubFormOpen = false; return Promise.resolve({ ok: true }); };
    app.controller.openClubForm = () => { app.controller.clubOwn = [{ id: 7, name: '코딩동아리' }]; app.controller.clubFormOpen = true; };
  });
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await expect(sheet.getByRole('radio', { name: '코딩동아리' })).toBeChecked();
  await expect(sheet.getByRole('textbox', { name: /^제목/ })).toHaveValue('코딩동아리 부원 모집');
  await expect(sheet.getByLabel('동아리 이름')).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: '지난 공고 불러오기' })).toBeVisible();
  // 다른 동아리 글도 올릴 수 있다.
  await sheet.getByRole('radio', { name: '다른 동아리' }).click();
  await expect(sheet.getByLabel('동아리 이름')).toBeVisible();
  await sheet.getByRole('radio', { name: '코딩동아리' }).click();
  await sheet.getByLabel('마감일').fill(DEADLINE);
  await sheet.getByRole('textbox', { name: /^본문/ }).fill('운영진이 올립니다');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet).toHaveCount(0);
  expect(await calls(page)).toMatchObject([['official', 7, { title: null, body: '운영진이 올립니다' }]]);
});

test('상시 모집을 켜면 마감일 칸이 사라지고 마감 없이 올릴 수 있다', async ({ page }) => {
  await setup(page);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await sheet.getByLabel('동아리 이름').fill('시험동아리');
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await expect(sheet.getByLabel('마감일')).toHaveCount(0);
  await sheet.getByRole('textbox', { name: /^본문/ }).fill('언제든 환영합니다');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(page.locator('.toast')).toContainText('올렸습니다');
  expect(((await calls(page))[0] as unknown[])[1]).toMatchObject({ alwaysOpen: true, deadline: '' });
});

test('남이 올린 글은 ⋯ 메뉴에서 신고한다', async ({ page }) => {
  await setup(page);
  await page.locator('notice-rows-screen a.row', { hasText: '남이 올린' }).click();
  await page.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await expect(page.getByRole('button', { name: '내리기' })).toHaveCount(0);
  await page.getByRole('button', { name: '신고하기' }).click();
  await page.getByRole('group', { name: '신고하기' }).getByRole('button', { name: '신고하기' }).click();
  expect(await calls(page)).toEqual([['report', 'club-campus/9202']]);
});

test('내가 올린 글은 ⋯ 메뉴에서 내린다', async ({ page }) => {
  await setup(page);
  await page.locator('notice-rows-screen a.row', { hasText: '내가 올린' }).click();
  await page.getByRole('button', { name: '더 보기 메뉴' }).first().click();
  await expect(page.getByRole('button', { name: '신고하기' })).toHaveCount(0);
  await page.getByRole('button', { name: '내리기' }).click();
  await page.getByRole('group', { name: '내리기' }).getByRole('button', { name: '내리기' }).click();
  expect(await calls(page)).toEqual([['withdraw', 'club-campus/9201']]);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg5OQEAAA6ABztCJuOAAAAAElFTkSuQmCC', 'base64');

test('사진을 고르고 올리면 글은 한 번만 올라가고, 실패한 사진만 다시 올린다', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown>;
    const w = window as unknown as { calls: unknown[][]; sizes: number[] };
    let first = true;
    app.submitClub = (_form: unknown, hasPhotos: boolean) => {
      w.calls.push(['submit', hasPhotos]);
      (app.controller as Record<string, unknown>).clubPosted = 'club-campus/9400';
      return Promise.resolve({ ok: true, noticeId: 'club-campus/9400' });
    };
    app.uploadClubPhotos = async (id: string, photos: { done?: boolean; blob: Blob }[]) => {
      const rest = photos.filter((photo) => !photo.done);
      w.calls.push(['photos', id, rest.length]);
      w.sizes = [];
      for (const photo of photos) { const bitmap = await createImageBitmap(photo.blob); w.sizes.push(Math.max(bitmap.width, bitmap.height)); }
      for (const photo of first ? rest.slice(0, 1) : rest) photo.done = true;
      const failed = photos.filter((photo) => !photo.done).length;
      first = false;
      return { failed, message: '연결을 확인하고 다시 시도해 주세요', retry: true };
    };
  });
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  const big = Buffer.from((await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 2000, height: 1000 });
    canvas.getContext('2d')!.fillRect(0, 0, 2000, 1000);
    return canvas.toDataURL('image/png').split(',')[1];
  })), 'base64');
  const input = sheet.locator('input[type=file]');
  await input.setInputFiles({ name: 'broken.heic', mimeType: 'image/heic', buffer: Buffer.from('nope') });
  await expect(sheet.getByRole('alert')).toContainText('열 수 없는 사진');
  await input.setInputFiles([{ name: 'a.png', mimeType: 'image/png', buffer: big }, ...[1, 2, 3, 4, 5].map((n) => ({ name: `${n}.png`, mimeType: 'image/png', buffer: PNG }))]);
  await expect(sheet.getByRole('img', { name: /^고른 사진/ })).toHaveCount(5);
  await expect(sheet.getByText('5/5장')).toBeVisible();
  await expect(sheet.getByRole('button', { name: '사진 고르기' })).toHaveCount(0);
  for (const n of [5, 4, 3]) await sheet.getByRole('button', { name: `사진 ${n} 빼기` }).click();
  await expect(sheet.getByRole('img', { name: /^고른 사진/ })).toHaveCount(2);
  expect(await sheet.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await sheet.getByLabel('동아리 이름').fill('시험동아리');
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await sheet.getByRole('textbox', { name: /^본문/ }).fill('첫 줄\n둘째 줄');
  await expect(sheet.getByRole('button', { name: '올리기' })).toBeInViewport({ ratio: 1 });
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert')).toContainText('글은 올렸습니다. 사진 1장은 올리지 못했습니다');
  await expect(sheet.getByLabel('동아리 이름')).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { sizes: number[] }).sizes)).toEqual([1280, 1]);
  await sheet.getByRole('button', { name: '사진 다시 올리기' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('올렸습니다');
  expect(await calls(page)).toEqual([['submit', true], ['photos', 'club-campus/9400', 2], ['photos', 'club-campus/9400', 1]]);
});

test('360px에서도 사진 칸이 옆으로 넘치지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await setup(page);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await sheet.locator('input[type=file]').setInputFiles([1, 2, 3, 4, 5].map((n) => ({ name: `${n}.png`, mimeType: 'image/png', buffer: PNG })));
  await expect(sheet.getByRole('img', { name: /^고른 사진/ })).toHaveCount(5);
  expect(await sheet.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('동아리 글의 그림은 저장해 둔 주소가 없으면 원본 사이트에 요청하지 않는다', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', (request) => { if (request.url().includes('cf-ea.everytime.kr')) requested.push(request.url()); });
  await setup(page);
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: { version: 1, id: 'club', summary: null, body: '모집합니다',
    body_html: '<p>모집합니다</p><img src="https://cf-ea.everytime.kr/attach/1.jpg">', images: ['https://cf-ea.everytime.kr/attach/2.jpg'], attachments: [] } }));
  await page.locator('notice-rows-screen a.row', { hasText: '남이 올린' }).click();
  const detail = page.locator('notice-detail-screen').first();
  await expect(detail).toContainText('그림을 불러오지 못했습니다');
  expect(requested).toEqual([]);
});

test('360px: 올리기 단추는 동아리·학회 탭에만 있고 보기 조건 줄이 넘치거나 두 줄이 되지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await setup(page);
  await expect(postButton(page)).toHaveCount(1);
  const row = page.getByRole('group', { name: '공지 보기 조건' });
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(48);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const item of await row.getByRole('button').all()) {
    const box = await item.boundingBox();
    if (box) expect(box.x + box.width).toBeLessThanOrEqual(360);
  }
  await page.getByRole('button', { name: /^성대 공지/ }).locator('visible=true').first().click();
  await expect(postButton(page)).toHaveCount(0);
});

test('내 동아리 목록이 늦게 와도 쓰던 학생 올리기 양식은 그대로다', async ({ page }) => {
  await setup(page);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await expect(sheet.getByText('관리자가 확인한 뒤에 다른 학생에게도 보입니다')).toBeVisible();
  await sheet.getByRole('textbox', { name: /^본문/ }).fill('함께 공부합니다');
  await page.evaluate(() => Object.assign(document.querySelector('notice-app') as unknown as object, { clubOwn: [{ id: 1, name: '공식동아리' }] }));
  await expect(sheet.getByRole('radio', { name: '다른 동아리' })).toHaveAttribute('aria-checked', 'true');
  await expect(sheet.getByLabel('동아리 이름')).toBeVisible();
});

test('내 글 고치기: 저장된 값이 채워지고 바꾼 값이 간다. 공개 중인 글은 동아리 이름을 바꾸지 않는다', async ({ page }) => {
  await setup(page);
  await page.evaluate((deadline) => {
    const app = document.querySelector('notice-app') as unknown as AppHandle & { openClubForm(post: unknown): void };
    const w = window as unknown as { calls: unknown[][] };
    app.submitClubEdit = (post: { ref: string }, form: unknown) => { w.calls.push(['edit', post.ref, form]); return Promise.resolve({ ok: true }); };
    app.openClubForm({ ref: 'club-campus/9201', noticeId: 'club-campus/9201', title: '내 모집', state: 'open', reason: null, official: false, clubName: '시험동아리',
      category: 'central', deadline: `${deadline}T14:59:00+00:00`, alwaysOpen: false, applyUrl: '', instagramUrl: '', body: '앞 글', editTitle: '내 모집' });
  }, DEADLINE);
  const sheet = page.getByRole('dialog', { name: '모집 공고 고치기' });
  await expect(sheet.getByText('확인할 때까지는 지금 글이 보입니다')).toBeVisible();
  await expect(sheet.getByLabel('동아리 이름')).toHaveCount(0);
  await expect(sheet.getByRole('textbox', { name: /^제목/ })).toHaveValue('내 모집');
  await expect(sheet.getByLabel('마감일')).toHaveValue(DEADLINE);
  await sheet.getByRole('textbox', { name: /^본문/ }).fill('바뀐 글');
  await sheet.getByRole('button', { name: '고치기' }).click();
  await expect.poll(() => calls(page)).toEqual([['edit', 'club-campus/9201', { title: '내 모집', name: '시험동아리', category: 'central', deadline: DEADLINE, alwaysOpen: false, applyUrl: '', instagramUrl: '', body: '바뀐 글' }]]);
});

test('사진 선택을 취소해도 빈 작성 창과 쓰던 공고를 그대로 유지한다', async ({ page }) => {
  await setup(page);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  const discard = page.getByRole('dialog', { name: '쓰던 글을 버릴까요?' });
  const cancelPicker = async () => {
    const picker = page.waitForEvent('filechooser');
    await sheet.getByRole('button', { name: '사진 고르기' }).click();
    // 운영체제 선택창 대신 파일 입력에서 발생하는 네이티브 취소 이벤트를 재현한다.
    await (await picker).element().dispatchEvent('cancel', { bubbles: true, cancelable: false });
    await expect(sheet).toBeVisible({ timeout: 1500 });
    await expect(discard).toHaveCount(0, { timeout: 1500 });
  };
  await cancelPicker();
  const title = sheet.getByRole('textbox', { name: /^제목/ });
  const body = sheet.getByRole('textbox', { name: /^본문/ });
  await title.fill('신입 회원 모집');
  await body.fill('함께 활동할 분을 모집합니다.');
  await cancelPicker();
  await expect(title).toHaveValue('신입 회원 모집');
  await expect(body).toHaveValue('함께 활동할 분을 모집합니다.');
  await sheet.evaluate(node => node.dispatchEvent(new Event('cancel', { cancelable: true })));
  await expect(discard).toBeVisible();
  await discard.getByRole('button', { name: '계속 쓰기' }).click();
  await expect(body).toHaveValue('함께 활동할 분을 모집합니다.');
  expect(await calls(page)).toEqual([]);
});
