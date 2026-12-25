import { expect, test, type Page } from '@playwright/test';
import { fastEntryFixture } from './fixtures/fast-entry.mjs';

// 휴대폰의 iOS식 움직임: 상세는 오른쪽에서 들어오고, 아래 창은 내려가며 닫힌다. PC와 '움직임 줄이기'에는 없다.
const moving = (page: Page) => page.evaluate(() => document.getAnimations().filter((a) => a.constructor.name === 'Animation').length);
const rows = (page: Page) => page.locator('notice-rows-screen a.row');

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`목록에서 상세로, 다시 목록으로 (${reducedMotion})`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion });
    await fastEntryFixture(page, { user: 'A' });
    await page.goto('/');
    await rows(page).first().waitFor();
    // 만들어지는 움직임을 모두 적어 둔다(짧아서 나중에 세면 놓친다).
    await page.evaluate(() => {
      const made: string[] = ((window as unknown as { made: string[] }).made = []);
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (frames, options) { made.push(this.className.toString().split(' ')[0]); return animate.call(this, frames, options); };
    });
    const made = () => page.evaluate(() => (window as unknown as { made: string[] }).made);
    await rows(page).first().click();
    const phone = info.project.name === 'mobile';
    const expected = phone && reducedMotion === 'no-preference';
    if (phone) await expect(page.locator('.reading')).toBeVisible();
    else await expect(page.locator('notice-detail-screen')).toBeVisible();
    expect(await made()).toEqual(expected ? ['reading'] : []);
    if (phone) {
      await page.getByRole('button', { name: '목록으로' }).click();
      await expect(rows(page).first()).toBeVisible();
      expect(await made()).toEqual(expected ? ['reading', 'list-screen'] : []);
    }
    await expect.poll(() => moving(page)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`아래 창 닫기, 선택 표시, 토스트 (${reducedMotion})`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion });
    await fastEntryFixture(page, { user: 'A' });
    const phone = info.project.name === 'mobile', on = reducedMotion === 'no-preference';
    await page.goto('/');
    await rows(page).first().waitFor();
    const sheet = page.getByRole('dialog', { name: '알림함' });
    await page.getByRole('button', { name: /^알림함/ }).locator('visible=true').click();
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: '닫기', exact: true }).click();
    await expect(sheet).toHaveCount(0);
    // 내려가는 그림자는 누를 수 없고 곧 사라진다. PC에는 만들지 않는다.
    const ghosts = page.locator('.sheet-ghost');
    if (!phone || !on) expect(await ghosts.count()).toBe(0);
    await expect(ghosts).toHaveCount(0);

    await page.goto('/?view=settings&section=feedback');
    const radios = page.getByRole('radio');
    await radios.first().waitFor();
    await radios.nth(1).click();
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true');
    const mark = page.getByRole('radiogroup').first().locator(':scope > span[aria-hidden]');
    if (!on) expect(await mark.count()).toBe(0);
    await expect(mark).toHaveCount(0);

    await page.goto('/');
    await rows(page).first().waitFor();
    await page.evaluate(() => (document.querySelector('notice-app') as unknown as { showToast(text: string): void }).showToast('알려 드릴게요'));
    await expect(page.locator('.toast')).toHaveCSS('animation-name', on ? 'toast-rise' : 'none');
  });
}
