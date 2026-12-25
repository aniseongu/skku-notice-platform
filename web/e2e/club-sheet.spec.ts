import { expect, test, type Page } from '@playwright/test';

// 모집 글 창: 휴대폰은 전체 화면, PC는 가운데 큰 창. 쓴 것이 있으면 어느 길로 닫아도 한 번 묻는다.
const form = (page: Page) => page.getByRole('dialog', { name: '모집 공고 올리기' });
const confirm = (page: Page) => page.getByRole('dialog', { name: '쓰던 글을 버릴까요?' });

async function setup(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto('/?view=settings&api=sample/api/v1');
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    const app = document.querySelector('notice-app') as unknown as Record<string, unknown> & { requestUpdate(): void };
    Object.assign(app, { authUserId: 'account-a', profileStatus: 'ready', onboardingDismissed: true, settingsCapped: true });
    app.loadClubPosts = () => Promise.resolve();
    app.requestUpdate();
  });
}
// 창을 닫은 자리를 바로 다시 누르면 앱이 버린다(겹눌림 막기). 사람 속도로 누른다.
const pause = (page: Page) => page.waitForTimeout(700);
const open = async (page: Page) => {
  await page.locator('platform-settings-screen').getByRole('button', { name: '모집 공고 올리기' }).click();
  await expect(form(page)).toBeVisible();
};

for (const [width, height] of [[360, 640], [412, 800], [1440, 900]] as const) {
  test(`창 크기와 고정된 제목·단추 (${width}px)`, async ({ page }) => {
    await setup(page, width, height);
    await open(page);
    const sheet = form(page), close = sheet.getByRole('button', { name: '닫기' }), submit = sheet.getByRole('button', { name: '올리기', exact: true });
    await expect(async () => {
      const box = (await sheet.boundingBox())!;
      if (width < 720) expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, width, height]);
      else {
        expect([box.width, box.height]).toEqual([560, height - 48]);
        expect([box.x, box.y]).toEqual([(width - 560) / 2, 24]);
      }
    }).toPass();
    await expect(sheet).toHaveCSS('border-top-left-radius', width < 720 ? '0px' : /^(?!0px)/ as unknown as string);
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeInViewport({ ratio: 1 });
    await sheet.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeInViewport({ ratio: 1 });
    expect(await sheet.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/form-${width}.png` });
    if (width < 720) {
      // 키보드가 올라온 만큼 낮아져도 고른 입력칸과 올리기 단추가 함께 보인다.
      await page.setViewportSize({ width, height: 380 });
      const link = sheet.getByRole('textbox', { name: /인스타그램/ });
      await link.focus();
      await link.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
      await expect(link).toBeInViewport({ ratio: 1 });
      await expect(submit).toBeInViewport({ ratio: 1 });
      expect((await link.boundingBox())!.y + (await link.boundingBox())!.height).toBeLessThanOrEqual((await submit.boundingBox())!.y);
    }
  });
}

const ways = {
  '닫기': (page: Page) => form(page).getByRole('button', { name: '닫기' }).click(),
  'Esc': (page: Page) => page.keyboard.press('Escape'),
  '뒤로 가기': (page: Page) => page.evaluate(() => history.back()),
  '바깥 누르기': (page: Page) => page.mouse.click(40, 450),
};
for (const [name, leave] of Object.entries(ways)) {
  // 바깥은 PC에만 있다(휴대폰은 전체 화면).
  for (const width of name === '바깥 누르기' ? [1440] : [360, 1440]) {
    test(`${name}: 안 썼으면 바로 닫고, 썼으면 묻는다 (${width}px)`, async ({ page }) => {
      await setup(page, width, 900);
      const url = page.url();
      await open(page);
      await leave(page);
      await expect(form(page)).toHaveCount(0);
      await expect(confirm(page)).toHaveCount(0);
      await expect(page).toHaveURL(url);
      await open(page);
      const title = form(page).getByRole('textbox', { name: '제목' });
      await title.fill('로봇 동아리');
      // 거듭 닫으려 해도 창과 쓴 글이 남는다.
      for (let again = 0; again < 2; again++) {
        await pause(page);
        await leave(page);
        await expect(confirm(page)).toBeVisible();
        if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/ask-${width}.png` });
        await confirm(page).getByRole('button', { name: '계속 쓰기' }).click();
        await expect(confirm(page)).toHaveCount(0);
        await expect(title).toHaveValue('로봇 동아리');
      }
      await pause(page);
      await leave(page);
      const discard = (await confirm(page).getByRole('button', { name: '버리기' }).boundingBox())!;
      const close = (await form(page).locator('header button').boundingBox())!;
      expect(discard.y > close.y + close.height || discard.x + discard.width < close.x).toBe(true);
      await confirm(page).getByRole('button', { name: '버리기' }).click();
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await expect(page).toHaveURL(url);
      expect(await page.evaluate(() => history.state?.clubForm)).toBeUndefined();
      await open(page);
      await expect(form(page).getByRole('textbox', { name: '제목' })).toHaveValue('');
    });
  }
}

test('썼다가 지우면 묻지 않고, 확인창의 Esc는 계속 쓰기다', async ({ page }) => {
  await setup(page, 360, 700);
  await open(page);
  const title = form(page).getByRole('textbox', { name: '제목' });
  await title.fill('가');
  await page.keyboard.press('Escape');
  await expect(confirm(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm(page)).toHaveCount(0);
  await expect(form(page)).toBeVisible();
  await title.fill('');
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});
