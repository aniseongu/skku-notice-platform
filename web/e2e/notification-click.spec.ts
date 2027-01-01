import { test, expect, type BrowserContext } from '@playwright/test';
import { deepLink, fastEntryFixture, school, sharedTitle, summaryOf } from './fixtures/fast-entry.mjs';

// 알림을 눌러 들어온 화면(딥링크 push=1)에서 속도와 Enter(원문 열기)를 확인한다.
// 원문(학교 서버)은 가짜로 답한다. 새 탭 이벤트는 첫 응답이 와야 나서, 실제 서버가 느리거나 막히면 시험이 실패한다.
const stubOriginal = (context: BrowserContext) => context.route('https://www.skku.edu/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>original</title>' }));

for (const [label, id] of [['목록에 있는 공지', `${school}/100`], ['목록에 없는 공유 공지', 'unsubscribed/777']] as const) {
  test(`notification click: ${label}`, async ({ page, context }) => {
    await fastEntryFixture(page, { delay: 120, judgmentOnly: true, hasKey: true });
    const start = Date.now();
    await page.goto(deepLink(id));
    const heading = page.getByRole('heading', { level: 1 }).or(page.getByRole('heading', { name: sharedTitle })).first();
    await heading.waitFor();
    const tHeading = Date.now() - start;
    let tSummary = -1;
    try { await page.getByText(summaryOf('A')).waitFor({ timeout: 8000 }); tSummary = Date.now() - start; } catch { /* 요약 없는 공지 */ }
    const tJudge = await page.getByText('판정 이유입니다.').waitFor({ timeout: 8000 }).then(() => Date.now() - start).catch(() => -1);
    console.log(`TIMING ${label}: heading=${tHeading}ms summary=${tSummary}ms judgment=${tJudge}ms`);
    const focused = await page.evaluate(() => document.activeElement?.tagName + '.' + (document.activeElement as HTMLElement)?.className?.toString().slice(0, 40));
    console.log(`FOCUS ${label}: ${focused}`);
    await stubOriginal(context);
    const popup = context.waitForEvent('page', { timeout: 3000 }).catch(() => null);
    await page.keyboard.press('Enter');
    const opened = await popup;
    console.log(`ENTER ${label}: opened=${!!opened}`);
    expect(opened, 'Enter가 원문을 새 탭으로 열어야 한다').not.toBeNull();
  });
}

test('notification entry asks for the notice summary and judgment before the other account requests', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fixture = await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  fixture.settings.infoGate = () => gate;
  await page.goto(deepLink());
  await expect.poll(() => fixture.requests.some((r) => r.endpoint === 'user_notice_summaries' && r.id === 'unsubscribed/777')).toBe(true);
  await page.waitForTimeout(700);
  expect(fixture.requests.some((r) => ['user_source_subscriptions', 'user_preferences', 'user_push_subscriptions'].includes(r.endpoint)),
    '요약·판정이 오기 전에는 다른 계정 조회를 보내지 않는다').toBe(false);
  release();
  await expect.poll(() => fixture.requests.some((r) => r.endpoint === 'user_source_subscriptions')).toBe(true);
  await expect(page.getByText('판정 이유입니다.')).toBeVisible();
});

// PC에서 행을 눌러 상세를 연 뒤 Enter: 행에 포커스가 남아 있어도 상세가 닫히지 않고 원문이 열려야 한다.
test('Enter after clicking a row opens the original and keeps the detail open', async ({ page, context }, info) => {
  test.skip(info.project.name.includes('mobile') || (page.viewportSize()?.width ?? 0) < 1080, 'PC 전용');
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto('/');
  const row = page.locator('a.row').first();
  await row.waitFor();
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  await stubOriginal(context);
  const popup = context.waitForEvent('page', { timeout: 3000 }).catch(() => null);
  await page.keyboard.press('Enter');
  expect(await popup, 'Enter가 원문을 새 탭으로 열어야 한다').not.toBeNull();
  await expect(row).toHaveAttribute('aria-current', 'true');
});
