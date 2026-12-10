import { test, expect } from '@playwright/test';
import { fastEntryFixture, school } from './fixtures/fast-entry.mjs';

// 내 질문에 답이 달린 알림(?notice=<id>&focus=questions)으로 들어오면 공지를 열고 질문·후기 구역이 펼쳐져 보인다.
const link = (id: string, focus?: string) => `/?notice=${encodeURIComponent(id)}${focus ? `&focus=${focus}` : ''}&push=1`;

test('focus=questions opens the notice with the question section expanded and in view', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`, 'questions'));
  const head = page.getByRole('button', { name: /^질문·후기/ });
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await expect(head).toBeInViewport();
  await expect(page).not.toHaveURL(/focus=/);   // 한 번 쓰면 주소에서 지운다
});

test('an unknown focus value is ignored and the section stays closed', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`, 'something'));
  const head = page.getByRole('button', { name: /^질문·후기/ });
  await expect(head).toBeVisible();
  await expect(head).toHaveAttribute('aria-expanded', 'false');
});

test('without focus the notice link behaves as before', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  const head = page.getByRole('button', { name: /^질문·후기/ });
  await expect(head).toHaveAttribute('aria-expanded', 'false');
});

// 이미 열려 있는 공지에 질문 알림이 다시 들어오는 경로(서비스 워커 메시지·알림함 모두 deepId·deepFocus를 넣고 resumeDeepLink를 부른다).
async function enterAgain(page: import('@playwright/test').Page, id: string) {
  await page.evaluate((noticeId) => {
    const app = (document.querySelector('notice-app') as unknown as { controller: Record<string, any> }).controller; // eslint-disable-line @typescript-eslint/no-explicit-any
    app.deepId = noticeId; app.deepFocus = 'questions'; app.resumeDeepLink();
  }, id);
}

test('a reply notification for the already open notice reads the questions again', async ({ page }) => {
  const fixture = await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  const head = page.getByRole('button', { name: /^질문·후기/ });
  await expect(head).toBeVisible();
  await page.waitForLoadState('networkidle');
  const count = () => fixture.requests.filter((r) => /question/i.test(r.endpoint ?? '')).length;
  const before = count();
  expect(before, '질문 구역이 처음 마운트될 때 한 번은 읽는다').toBeGreaterThan(0);
  await enterAgain(page, `${school}/100`);
  await expect.poll(count).toBeGreaterThan(before);
  await expect(head).toHaveAttribute('aria-expanded', 'true');
});

test('a second reply notification opens the section again after the user closed it', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`, 'questions'));
  const head = page.getByRole('button', { name: /^질문·후기/ });
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await enterAgain(page, `${school}/100`);
  await expect(head).toHaveAttribute('aria-expanded', 'true');
});

test('re-entering an open notice waits for the questions to be read again before expanding', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  const head = page.getByRole('button', { name: /^질문·후기/ });
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await page.waitForLoadState('networkidle');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = 0;
  await page.route(/\/qe_list_questions$/, async (route) => { held++; await gate; await route.fallback(); });
  await enterAgain(page, `${school}/100`);
  await expect.poll(() => held).toBeGreaterThan(0);
  await page.waitForTimeout(400);
  await expect(head, '다시 읽는 동안에는 펼치지 않는다').toHaveAttribute('aria-expanded', 'false');
  expect(await page.evaluate(() => (document.querySelector('notice-app') as unknown as { controller: { focusQuestionsId: string | null } }).controller.focusQuestionsId), '읽기가 끝나기 전에는 소비하지 않는다').not.toBeNull();
  release();
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await expect(head).toBeInViewport();
});

// 세로 태블릿(768px)에서 알림으로 들어오면 휴대폰처럼 공지 하나만 보인다(3칸으로 쪼개지 않는다).
test('a notification link on a portrait tablet shows the notice alone, like on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  await expect(page.getByRole('button', { name: /^질문·후기/ })).toBeVisible();
  await expect(page.locator('.app.is-reading')).toHaveCount(1);
  await expect(page.locator('.detail-pane')).toBeHidden();
  const box = (await page.locator('.reading').boundingBox())!;
  expect(box.width).toBeGreaterThan(700);   // 본문이 화면 폭을 쓴다
});
