import { test, expect } from '@playwright/test';
import { deepLink, fastEntryFixture, school, sharedTitle, summaryOf } from './fixtures/fast-entry.mjs';

// 알림을 눌러 들어온 화면(딥링크 push=1)에서 속도와 Enter(원문 열기)를 확인한다.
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
    const tJudge = await page.getByText('판정 이유예요.').waitFor({ timeout: 8000 }).then(() => Date.now() - start).catch(() => -1);
    console.log(`TIMING ${label}: heading=${tHeading}ms summary=${tSummary}ms judgment=${tJudge}ms`);
    const focused = await page.evaluate(() => document.activeElement?.tagName + '.' + (document.activeElement as HTMLElement)?.className?.toString().slice(0, 40));
    console.log(`FOCUS ${label}: ${focused}`);
    const popup = context.waitForEvent('page', { timeout: 3000 }).catch(() => null);
    await page.keyboard.press('Enter');
    const opened = await popup;
    console.log(`ENTER ${label}: opened=${!!opened}`);
    expect(opened, 'Enter가 원문을 새 탭으로 열어야 한다').not.toBeNull();
  });
}
