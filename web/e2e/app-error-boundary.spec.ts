import { test, expect } from '@playwright/test';

// 화면을 그리다 오류가 나면 흰 화면으로 두지 않고, 단추 하나("다시 불러오기")만 준다(새로고침이라는 말은 쓰지 않는다).
test('a render crash shows one recovery button instead of a blank screen', async ({ page }) => {
  page.on('pageerror', () => undefined);
  await page.goto('/?api=sample/api/v1');
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  // 목록이 배열이 아니면 그리는 중 오류가 난다.
  await page.evaluate(() => { const app = document.querySelector('notice-app') as any; app.notices = {}; app.generatedAt = `broken-${Date.now()}`; });
  const alert = page.getByRole('alert').filter({ hasText: '화면을 불러오지 못했습니다' });
  await expect(alert).toBeVisible();
  await expect(alert.getByRole('button', { name: '다시 불러오기' })).toBeVisible();
  await expect(alert).not.toContainText('새로고침');
  // 단추를 누르면 다시 불러와 목록이 돌아온다.
  await alert.getByRole('button', { name: '다시 불러오기' }).click();
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
});
