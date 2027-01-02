import { expect, test } from '@playwright/test';
import { fastEntryFixture } from './fixtures/fast-entry.mjs';

test('reopening unchanged notices avoids list reads but always checks collection time', async ({ page }) => {
  const signature = { total: 2, latest: new Date().toISOString() };
  const fixture = await fastEntryFixture(page, { signature, feedDelay: 600 });
  const reads = (endpoint: string) => fixture.requests.filter((r) => r.endpoint === endpoint && !r.id).length;
  const visit = async () => {
    fixture.requests.length = 0;
    await page.goto('/');
    await page.waitForFunction(() => !document.querySelector('notice-app')?.controller?.loading && document.querySelector('notice-rows-screen .row') && document.querySelector('.updated')?.textContent?.includes('기준'));
    const ms = Math.round(await page.evaluate(() => performance.now()));
    return { ms, lists: reads('platform_notices'), sources: reads('platform_sources'), checks: reads('notice_feed_signature') };
  };
  const cold = await visit();
  await page.waitForFunction(async () => !!(await (await import('/src/list-cache.ts')).loadListCache('A')));
  const warm = await visit();
  console.log('entry-metrics', JSON.stringify({ cold, warm }));
  expect(cold.lists).toBe(1);
  expect(warm).toMatchObject({ lists: 0, sources: 1, checks: 1 });
  await page.evaluate(() => document.querySelector('notice-app')!.controller.collectNow());
  expect(reads('platform_notices'), 'a manual refresh of an unchanged list only asks for the signature').toBe(0);
  expect(reads('notice_feed_signature')).toBe(2);
  fixture.settings.signature = { ...signature, latest: new Date(Date.now() + 10_000).toISOString() };
  const changed = page.waitForRequest((request) => request.url().includes('/rest/v1/platform_notices?'));
  expect((await visit()).lists).toBe(1);
  expect(new URL((await changed).url()).searchParams.get('updated_at'), 'only rows changed since the last read').toMatch(/^gte\./);
});
