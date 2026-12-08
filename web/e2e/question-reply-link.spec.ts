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
