import { expect, test, type Page } from '@playwright/test';
import { deepLink, fastEntryFixture } from './fixtures/fast-entry.mjs';

const sizes = [{ width: 360, height: 780 }, { width: 412, height: 891 }, { width: 1080, height: 720 }, { width: 1440, height: 900 }];
const BLOCKED = '성균관대 구글 계정(@g.skku.edu)으로만 가입할 수 있어요. 학교 계정을 골라 다시 눌러 주세요';
const RULE = '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)만 쓸 수 있어요';
const showcase = (page: Page) => page.locator('.login-showcase');
const google = (page: Page) => page.getByRole('button', { name: 'Google로 계속하기' });
const rejectedParams = new URLSearchParams({ error: 'server_error', error_code: 'unexpected_failure', error_description: 'signup_domain_not_allowed' }).toString();

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', '화면 폭은 시험 안에서 정한다');
  await fastEntryFixture(page, { user: null });
});

test('장면이 저절로 넘어가고 배치가 밀리지 않으며 멈춤 단추로 선다', async ({ page }) => {
  await page.setViewportSize(sizes[3]);
  await page.goto('/');
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await page.evaluate(async () => {
    await document.fonts.ready;
    const state = window as unknown as { __cls: number };
    state.__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.__cls += (entry as unknown as { value: number }).value;
    }).observe({ type: 'layout-shift' });
  });
  for (const scene of ['1', '2', '0']) await expect(showcase(page)).toHaveAttribute('data-scene', scene, { timeout: 6000 });
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBe(0);
  await expect(showcase(page).locator('[aria-live]')).toHaveCount(0);
  await expect(showcase(page).locator('.showcase-caption')).toHaveCount(3);
  await page.getByRole('button', { name: '예시 화면 멈추기' }).click();
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await page.getByRole('button', { name: '예시 화면 다시 보기' }).click();
  await page.mouse.move(0, 0);
  await expect(showcase(page)).toHaveAttribute('data-scene', '1', { timeout: 6000 });
});

test('목록의 첫 줄이 눌린 뒤 같은 공지가 열리고 알림으로 온다', async ({ page }) => {
  await page.setViewportSize(sizes[3]);
  await page.goto('/');
  const row = showcase(page).locator('.showcase-pick').first();
  const clear = 'rgba(0, 0, 0, 0)';
  await expect(row).toContainText('겨울방학 소프트웨어 인턴 모집 안내');
  await expect(row).toContainText('D-14');
  await expect(row).toHaveCSS('background-color', clear);
  await expect(row).not.toHaveCSS('background-color', clear, { timeout: 4000 });
  await expect(showcase(page)).toHaveAttribute('data-scene', '1', { timeout: 3000 });
  await expect(showcase(page).getByText('[소프트웨어학과] 겨울방학 소프트웨어 인턴 모집 안내').first()).toBeAttached();
});

test('마우스를 올린 동안 서고 벗어나면 이어 가며, 터치는 굳히지 않는다', async ({ page }) => {
  await page.setViewportSize(sizes[3]);
  await page.goto('/');
  await showcase(page).hover();
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await page.mouse.move(0, 0);
  await expect(showcase(page)).toHaveAttribute('data-scene', '1', { timeout: 6000 });
  await showcase(page).dispatchEvent('pointerover', { pointerType: 'touch' });
  await expect(showcase(page)).toHaveAttribute('data-scene', '2', { timeout: 6000 });
});

test('키보드 초점이 들어오면 서고 재생 단추로만 다시 간다', async ({ page }) => {
  await page.goto('/');
  const toggle = page.getByRole('button', { name: /^예시 화면/ });
  await toggle.waitFor();
  // Tab 순서는 멈춤·재생 단추가 장면 단추보다 먼저다.
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAccessibleName('예시 화면 다시 보기');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('radio', { name: '모아보기' })).toBeFocused();
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(showcase(page)).toHaveAttribute('data-scene', '1', { timeout: 6000 });
  // 감춘 설명은 글자는 남고 낭독에서는 빠진다.
  await expect(showcase(page).locator('.showcase-caption[aria-hidden="true"]')).toHaveCount(2);
});

test('탭이 숨거나 예시가 화면 밖이면 넘기지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 420 });
  await page.goto('/');
  const setHidden = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await setHidden(true);
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await setHidden(false);
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await page.evaluate(() => scrollTo(0, 0));
  await expect(showcase(page)).toHaveAttribute('data-scene', '1', { timeout: 6000 });
});

test('장면 단추를 누르면 그 장면에서 멈춘다', async ({ page }) => {
  await page.goto('/');
  const pick = page.getByRole('radio', { name: '마감 알림', exact: true });
  await pick.click();
  await expect(showcase(page)).toHaveAttribute('data-scene', '2');
  await expect(pick).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('button', { name: '예시 화면 다시 보기' })).toBeVisible();
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '2');
});

test('움직임 줄이기에서는 첫 장면에 서 있고 단추로 바로 바꾼다', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '예시 화면 다시 보기' })).toBeVisible();
  await page.waitForTimeout(4500);
  await expect(showcase(page)).toHaveAttribute('data-scene', '0');
  await expect(showcase(page).locator('.showcase-pick').first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.getByRole('radio', { name: '맞춤 확인', exact: true }).click();
  await expect(showcase(page)).toHaveAttribute('data-scene', '1');
  expect(await showcase(page).evaluate((root) => root.getAnimations({ subtree: true }).length)).toBe(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`로그인 단추와 가입 안내가 첫 화면에 보인다 (${scheme})`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of sizes) {
      await page.setViewportSize(size);
      await page.goto('/');
      await expect(google(page)).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const button = (await google(page).boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual(size.height);
      await expect(page.locator('.signup-note')).toContainText(RULE);
      await expect(page.locator('.signup-note')).toContainText('이미 가입한 계정은 그대로 로그인하면 돼요');
      const overflow = await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight]);
      expect(overflow[0]).toBeLessThanOrEqual(0);
      if (size.width === 1440) expect(overflow[1]).toBeLessThanOrEqual(0);
      for (const control of [...await showcase(page).getByRole('button').all(), ...await showcase(page).getByRole('radio').all()]) {
        const box = (await control.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      }
      // 틀 안의 장식 화면은 초점을 받지 않고 낭독에서는 그림 하나다.
      await expect(showcase(page).getByRole('img', { name: '성공 앱 예시 화면' })).toHaveAttribute('inert', '');
      if (process.env.CAPS) for (const [index, name] of ['모아보기', '맞춤 확인', '마감 알림'].entries()) {
        await page.getByRole('radio', { name, exact: true }).click();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(1100);
        await page.screenshot({ path: `${process.env.CAPS}/${size.width}-${scheme}-${index + 1}.png` });
      }
    }
  });
}

for (const [kind, path] of [['query', `/?${rejectedParams}`], ['hash', `/#${rejectedParams}`]]) {
  test(`가입 거절 주소(${kind})는 안내를 보이고 주소를 지운다`, async ({ page }) => {
    await page.addInitScript(() => { if (!sessionStorage.getItem('intent-seeded')) { sessionStorage.setItem('intent-seeded', '1'); sessionStorage.setItem('club-post-intent', JSON.stringify({ at: Date.now() })); } });
    await page.route('**/auth/v1/authorize**', (route) => route.fulfill({ status: 204 }));
    await page.goto(path);
    await expect(page.getByRole('alert')).toHaveText(BLOCKED);
    await expect.poll(() => { const url = new URL(page.url()); return url.search + url.hash; }).toBe('');
    expect(await page.evaluate(() => sessionStorage.getItem('club-post-intent'))).toBeNull();
    // 뒤따르는 인증 이벤트에도 남아 있다.
    await page.waitForTimeout(1000);
    await expect(page.getByRole('alert')).toHaveText(BLOCKED);
    await google(page).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
}

test('공유 링크에서 거절되면 로그인 시트에 안내와 가입 조건이 보인다', async ({ page }) => {
  await page.goto(`${deepLink()}&${rejectedParams}`);
  const panel = page.getByRole('region', { name: '로그인 안내' });
  await expect(panel.getByRole('alert')).toHaveText(BLOCKED);
  await expect(panel.locator('.signup-note')).toHaveText(RULE);
  expect(new URL(page.url()).searchParams.has('error_description')).toBe(false);
  expect(new URL(page.url()).searchParams.has('notice')).toBe(true);
});

test('취소 같은 다른 오류는 문구 없이 주소만 지운다', async ({ page }) => {
  await page.goto('/?error=access_denied&error_description=User+denied+%3Cb%3Ex%3C%2Fb%3E');
  await expect(google(page)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).search).toBe('');
});
