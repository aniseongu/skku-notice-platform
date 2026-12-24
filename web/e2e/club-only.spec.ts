import { expect, test, type Page } from '@playwright/test';

// 모집 공고만 올리러 온 사람: 첫 설정 없이 올리기, 다른 화면으로 가려 할 때 첫 설정.
type AppHandle = Record<string, unknown>;
const KEY = 'club-post-intent';

/** 첫 설정을 하지 않은 계정. intent를 주면 로그인하고 돌아온 상태가 된다. */
async function firstRun(page: Page, intent?: { at: number; userId?: string }) {
  await page.goto('/?api=sample/api/v1');
  await page.locator('notice-rows-screen a.row').first().waitFor();
  await page.evaluate(({ key, intent }) => {
    if (intent) sessionStorage.setItem(key, JSON.stringify(intent));
    const app = document.querySelector('notice-app') as unknown as AppHandle;
    app.loadClubPosts = () => Promise.resolve();
    Object.assign(app, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: false });
  }, { key: KEY, intent });
}
const onboarding = (page: Page) => page.getByRole('dialog').filter({ hasText: '주전공' });
const form = (page: Page) => page.getByRole('dialog', { name: '모집 공고 올리기' });
const mine = (page: Page) => page.getByRole('heading', { name: '내가 올린 글' });

test('로그인 화면에서 올리기를 골랐으면 첫 설정 없이 올리기 창이 바로 열리고, 닫으면 내가 올린 글이 보인다', async ({ page }) => {
  await firstRun(page, { at: Date.now() });
  await expect(form(page)).toBeVisible();
  await expect(onboarding(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(mine(page)).toBeVisible();
  // 공지 화면으로 가려 하면 그때 첫 설정을 시작한다.
  await page.getByRole('button', { name: '내 공지도 받아 볼래요' }).click();
  await expect(onboarding(page)).toBeVisible();
  expect(await page.evaluate((key) => sessionStorage.getItem(key), KEY)).toBeNull();
});

test('첫 설정 첫 화면의 "모집 공고만 올릴래요" 한 번으로 올리기 창이 열린다', async ({ page }) => {
  await firstRun(page);
  await page.getByRole('button', { name: '모집 공고만 올릴래요' }).click();
  await expect(form(page)).toBeVisible();
  await expect(onboarding(page)).toHaveCount(0);
});

for (const [name, intent] of [['오래된 뜻', { at: Date.now() - 31 * 60_000 }], ['다른 계정의 뜻', { at: Date.now(), userId: 'account-b' }]] as const) {
  test(`${name}은 버리고 첫 설정을 시작한다`, async ({ page }) => {
    await firstRun(page, intent);
    await expect(onboarding(page)).toBeVisible();
    await expect(form(page)).toHaveCount(0);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), KEY)).toBeNull();
  });
}

test('돌려보낸 수정 글은 메뉴에 수정 취소와 마감이 있다', async ({ page }) => {
  await firstRun(page);
  await page.getByRole('button', { name: '모집 공고만 올릴래요' }).click();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as AppHandle;
    app.clubPosts = { status: 'ready', rows: [{ ref: 'club-campus/9', noticeId: 'club-campus/9', title: '고친 모집', state: 'rejected', reason: 'ad', official: false }] };
  });
  await page.getByRole('button', { name: /더 보기|더보기|메뉴/ }).first().click();
  await expect(page.getByText('수정 취소', { exact: true })).toBeVisible();
  await expect(page.getByText('마감', { exact: true })).toBeVisible();
});

const state = (page: Page, values: Record<string, unknown>) => page.evaluate((v) => {
  const app = document.querySelector('notice-app') as unknown as AppHandle;
  Object.assign(app, v);
}, values);

test('탭을 닫았다 다시 와도 올리기 화면이고 창은 저절로 열지 않는다. 다른 계정은 첫 설정부터다', async ({ page }) => {
  await firstRun(page);
  await page.getByRole('button', { name: '모집 공고만 올릴래요' }).click();
  await page.evaluate(() => sessionStorage.clear());
  await firstRun(page);
  await expect(mine(page)).toBeVisible();
  await expect(form(page)).toHaveCount(0);
  await expect(onboarding(page)).toHaveCount(0);
  // 다른 계정(계정이 바뀌면 앱이 올리기 화면 상태를 비운다): 앞 계정의 뜻을 쓰지 않는다.
  await state(page, { clubOnly: false, authUserId: 'account-b' });
  await expect(onboarding(page)).toBeVisible();
});

test('확인을 기다리는 글이 있으면 알림을 권하고, 막혀 있으면 화면에서 볼 수 있다고만 알린다', async ({ page }) => {
  await firstRun(page);
  await page.getByRole('button', { name: '모집 공고만 올릴래요' }).click();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as AppHandle;
    const w = window as unknown as { asked: number };
    w.asked = 0;
    app.enablePush = () => { w.asked++; return Promise.resolve(); };
    app.clubPosts = { status: 'ready', rows: [{ ref: 'review/1', noticeId: null, title: '새 모집', state: 'review', official: false }] };
    app.pushStatus = 'off';
  });
  await page.getByRole('button', { name: '알림 받기' }).click();
  expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1);
  await state(page, { pushStatus: 'denied' });
  await expect(page.getByRole('button', { name: '알림 받기' })).toHaveCount(0);
  await expect(page.getByText('결과는 이 화면에서도 볼 수 있어요')).toBeVisible();
});

test('올리기 화면에서 공개된 내 글을 누르면 첫 설정 없이 시트로 본다', async ({ page }) => {
  await firstRun(page);
  await page.getByRole('button', { name: '모집 공고만 올릴래요' }).click();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as AppHandle;
    app.loadMyPostBody = () => Promise.resolve('함께해요 본문');
    app.clubPosts = { status: 'ready', rows: [{ ref: 'club-campus/9', noticeId: 'club-campus/9', title: '올라간 모집', state: 'open', official: false }] };
  });
  await page.getByRole('button', { name: /올라간 모집/ }).first().click();
  await expect(page.getByRole('dialog', { name: '올라간 모집' })).toContainText('함께해요 본문');
  await expect(onboarding(page)).toHaveCount(0);
});
