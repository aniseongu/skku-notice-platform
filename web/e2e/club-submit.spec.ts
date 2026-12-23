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

async function setup(page: Page) {
  await page.route('**/notices.json', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    data.sources.push(...SOURCES);
    data.notices.push(...NOTICES);
    await route.fulfill({ response: res, json: data });
  });
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: { version: 1, id: 'club', summary: null, body: '모집해요', body_html: '<p>모집해요</p>', attachments: [] } }));
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.evaluate(({ school }) => {
    const app = document.querySelector('notice-app') as unknown as AppHandle & { calls: unknown[][] };
    const w = window as unknown as { calls: unknown[][] };
    w.calls = [];
    app.settingsReady = () => true;
    Object.assign(app, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: true, subscriptions: [...school, 'club-campus'], subscriptionsLoading: false, subscriptionsError: '',
      clubMine: new Set(['club-campus/9201']), clubNames: [{ name: '시험동아리', kind: 'central' }] });
    // 서버 대신: 올리기는 목록에 글을 더하고 창을 닫는다.
    app.submitClub = (form: unknown) => {
      w.calls.push(['submit', form]);
      app.clubFormOpen = false;
      app.toast = '올렸어요';
      return Promise.resolve({ ok: true });
    };
    app.withdrawClub = (id: string) => { w.calls.push(['withdraw', id]); return Promise.resolve(); };
    app.reportClub = (id: string) => { w.calls.push(['report', id]); return Promise.resolve(); };
  }, { school: SCHOOL });
  await page.getByRole('button', { name: /^동아리·학회/ }).first().click();
}
// 설정 › 알림 › 동아리·학회 › 모집 공고 올리기.
const openForm = async (page: Page) => {
  await page.getByRole('button', { name: '설정', exact: true }).locator('visible=true').click();
  await page.locator('platform-settings-screen').getByRole('link', { name: /^알림/ }).first().click();
  await page.getByRole('button', { name: '모집 공고 올리기' }).click();
};
const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: unknown[][] }).calls);

test('모집 공고 올리기: 탭 → 올리기 단추 → 입력 → 올리기 → 토스트', async ({ page }) => {
  await setup(page);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  // 창이 화면보다 길어도 단추 줄은 처음부터 보인다.
  await expect(sheet.getByRole('button', { name: '올리기' })).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByRole('button', { name: '닫기' })).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByText('다른 학생에게도 보여요. 동아리 이름과 마감만 필수예요.')).toBeVisible();
  // 빈 채로 올리면 고칠 곳이 안내되고 서버로 가지 않는다.
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert').filter({ hasText: '동아리 이름' })).toBeVisible();
  await expect(sheet.getByRole('alert').filter({ hasText: '마감일' })).toBeVisible();
  expect(await calls(page)).toEqual([]);
  // 허용하지 않은 링크는 거절한다.
  await sheet.getByLabel('동아리 이름').fill('시험동아리');
  await sheet.getByRole('radio', { name: '학회' }).click();
  await sheet.getByLabel('마감일').fill(DEADLINE);
  await sheet.getByLabel('지원 링크 (선택)').fill('https://naver.me/abc');
  await sheet.getByLabel('인스타그램 게시물 링크 (선택)').fill('https://instagram.com/p/Cabc123/');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert').filter({ hasText: '폼' })).toBeVisible();
  await expect(sheet.getByRole('alert').filter({ hasText: 'instagram.com/p' })).toBeVisible();
  expect(await calls(page)).toEqual([]);
  // 고치면 올라가고 토스트가 뜬다.
  await sheet.getByLabel('지원 링크 (선택)').fill('https://forms.gle/abc123');
  await sheet.getByLabel('인스타그램 게시물 링크 (선택)').fill('https://www.instagram.com/p/Cabc123/');
  await sheet.getByLabel('한 줄 소개 (선택)').fill('함께 공부해요');
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(page.locator('.toast')).toContainText('올렸어요');
  await expect(sheet).toHaveCount(0);
  const [[name, form]] = await calls(page) as [string, Record<string, unknown>][];
  expect(name).toBe('submit');
  expect(form).toMatchObject({ name: '시험동아리', category: 'academic', deadline: DEADLINE, alwaysOpen: false, applyUrl: 'https://forms.gle/abc123', instagramUrl: 'https://www.instagram.com/p/Cabc123/', summary: '함께 공부해요' });
});

test('상시 모집을 켜면 마감일 칸이 사라지고 마감 없이 올릴 수 있다', async ({ page }) => {
  await setup(page);
  await openForm(page);
  const sheet = page.getByRole('dialog', { name: '모집 공고 올리기' });
  await sheet.getByLabel('동아리 이름').fill('시험동아리');
  await sheet.getByRole('switch', { name: '상시 모집' }).click();
  await expect(sheet.getByLabel('마감일')).toHaveCount(0);
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(page.locator('.toast')).toContainText('올렸어요');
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
      (app.controller as Record<string, unknown>).clubPosted = true;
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
  await sheet.getByRole('textbox', { name: /^모집 글/ }).fill('첫 줄\n둘째 줄');
  await expect(sheet.getByRole('button', { name: '올리기' })).toBeInViewport({ ratio: 1 });
  await sheet.getByRole('button', { name: '올리기' }).click();
  await expect(sheet.getByRole('alert')).toContainText('글은 올렸어요. 사진 1장은 올리지 못했어요');
  await expect(sheet.getByLabel('동아리 이름')).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { sizes: number[] }).sizes)).toEqual([1280, 1]);
  await sheet.getByRole('button', { name: '사진 다시 올리기' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('올렸어요');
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
  await page.route('**/notices/club-*/*.json', (route) => route.fulfill({ json: { version: 1, id: 'club', summary: null, body: '모집해요',
    body_html: '<p>모집해요</p><img src="https://cf-ea.everytime.kr/attach/1.jpg">', images: ['https://cf-ea.everytime.kr/attach/2.jpg'], attachments: [] } }));
  await page.locator('notice-rows-screen a.row', { hasText: '남이 올린' }).click();
  const detail = page.locator('notice-detail-screen').first();
  await expect(detail).toContainText('그림을 불러오지 못했어요');
  expect(requested).toEqual([]);
});
