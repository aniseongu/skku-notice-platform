import { test, expect } from '@playwright/test';
import { fastEntryFixture, school } from './fixtures/fast-entry.mjs';

// 댓글 알림(?notice=<id>&focus=questions)으로 들어오면 공지를 열고 댓글 구역으로 스크롤한다. 댓글은 늘 펼쳐져 있다.
const link = (id: string, focus?: string) => `/?notice=${encodeURIComponent(id)}${focus ? `&focus=${focus}` : ''}&push=1`;

// 댓글 구역으로 스크롤한 횟수. 저절로 입력칸에 초점이 가지 않는지도 함께 본다.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const original = Element.prototype.scrollIntoView;
    (window as unknown as { qeScrolls: number }).qeScrolls = 0;
    Element.prototype.scrollIntoView = function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
      if (this.matches('section.qe')) (window as unknown as { qeScrolls: number }).qeScrolls++;
      original.call(this, arg);
    };
  });
});
const scrolls = (page: import('@playwright/test').Page) => page.evaluate(() => (window as unknown as { qeScrolls: number }).qeScrolls);
const heading = (page: import('@playwright/test').Page) => page.getByRole('heading', { name: /^댓글/ });
const box = (page: import('@playwright/test').Page) => page.getByRole('textbox', { name: '댓글' });

test('focus=questions opens the notice with the comment section in view', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`, 'questions'));
  await expect.poll(() => scrolls(page)).toBe(1);
  await expect(heading(page)).toBeInViewport();
  await expect(box(page)).toBeVisible();
  await expect(box(page)).not.toBeFocused();
  await expect(page).not.toHaveURL(/focus=/);   // 한 번 쓰면 주소에서 지운다
});

test('an unknown focus value is ignored and nothing scrolls to the comments', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`, 'something'));
  await expect(box(page)).toBeVisible();
  expect(await scrolls(page)).toBe(0);
});

test('without focus the comments are open without scrolling or focusing the input', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  await expect(box(page)).toBeVisible();
  await expect(box(page)).not.toBeFocused();
  expect(await scrolls(page)).toBe(0);
});

// 이미 열려 있는 공지에 댓글 알림이 다시 들어오는 경로(서비스 워커 메시지·알림함 모두 deepId·deepFocus를 넣고 resumeDeepLink를 부른다).
async function enterAgain(page: import('@playwright/test').Page, id: string) {
  await page.evaluate((noticeId) => {
    const app = (document.querySelector('notice-app') as unknown as { controller: Record<string, any> }).controller; // eslint-disable-line @typescript-eslint/no-explicit-any
    app.deepId = noticeId; app.deepFocus = 'questions'; app.resumeDeepLink();
  }, id);
}

test('a reply notification for the already open notice reads the comments again', async ({ page }) => {
  const fixture = await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  await expect(box(page)).toBeVisible();
  await page.waitForLoadState('networkidle');
  const count = () => fixture.requests.filter((r) => /qe_list_comments/.test(r.endpoint ?? '')).length;
  const before = count();
  expect(before, '상세를 열 때 댓글은 한 번만 읽는다').toBe(1);
  await enterAgain(page, `${school}/100`);
  await expect.poll(count).toBeGreaterThan(before);
  await expect.poll(() => scrolls(page)).toBe(1);
});

test('a second reply notification scrolls to the comments again', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`, 'questions'));
  await expect.poll(() => scrolls(page)).toBe(1);
  await enterAgain(page, `${school}/100`);
  await expect.poll(() => scrolls(page)).toBe(2);
  await expect(heading(page)).toBeInViewport();
});

test('re-entering an open notice waits for the comments to be read again before scrolling', async ({ page }) => {
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  await expect(box(page)).toBeVisible();
  await page.waitForLoadState('networkidle');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = 0;
  await page.route(/\/qe_list_comments$/, async (route) => { held++; await gate; await route.fallback(); });
  await enterAgain(page, `${school}/100`);
  await expect.poll(() => held).toBeGreaterThan(0);
  await page.waitForTimeout(400);
  expect(await scrolls(page), '다시 읽는 동안에는 스크롤하지 않는다').toBe(0);
  expect(await page.evaluate(() => (document.querySelector('notice-app') as unknown as { controller: { focusQuestionsId: string | null } }).controller.focusQuestionsId), '읽기가 끝나기 전에는 소비하지 않는다').not.toBeNull();
  release();
  await expect.poll(() => scrolls(page)).toBe(1);
  await expect(heading(page)).toBeInViewport();
});

// 세로 태블릿(768px)에서 알림으로 들어오면 휴대폰처럼 공지 하나만 보인다(3칸으로 쪼개지 않는다).
test('a notification link on a portrait tablet shows the notice alone, like on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await fastEntryFixture(page, { judgmentOnly: true, hasKey: true });
  await page.goto(link(`${school}/100`));
  await expect(heading(page)).toBeVisible();
  await expect(page.locator('.app.is-reading')).toHaveCount(1);
  await expect(page.locator('.detail-pane')).toBeHidden();
  const box = (await page.locator('.reading').boundingBox())!;
  expect(box.width).toBeGreaterThan(700);   // 본문이 화면 폭을 쓴다
});
