import { expect, test, type Page } from '@playwright/test';
import { deepLink, fastEntryFixture } from './fixtures/fast-entry.mjs';

const sizes = [{ width: 360, height: 780 }, { width: 412, height: 891 }, { width: 980, height: 2120 }, { width: 1080, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }];
const BLOCKED = '학교 계정(@g.skku.edu)으로 로그인해 주세요';
const RULE = '@g.skku.edu 계정으로 가입해요';
const AGE = '만 14세 이상';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const showcase = (page: Page) => page.locator('.login-showcase');
const stage = (page: Page) => page.locator('.showcase-stage');
const toggle = (page: Page) => page.getByRole('button', { name: /^예시 화면/ });
const google = (page: Page) => page.getByRole('button', { name: 'Google로 계속하기' });
const rejectedParams = new URLSearchParams({ error: 'server_error', error_code: 'unexpected_failure', error_description: 'signup_domain_not_allowed' }).toString();
const scene = (page: Page, value: string) => expect(showcase(page)).toHaveAttribute('data-scene', value);

/** 연다. 예시가 화면에 들어와 움직이기 시작할 때까지 기다린다. */
async function open(page: Page, size = sizes[4]) {
  await page.setViewportSize(size);
  await page.goto('/');
  await stage(page).waitFor();
  await expect.poll(() => running(page)).toBe(true);
}
// 예시의 움직임은 모두 한 시간표(showcase-motion.ts)를 따르고 id가 있다.
const running = (page: Page) => page.evaluate(() => { const film = document.getAnimations().filter((item) => item.id); return film.length > 20 && film.every((item) => item.playState === 'running'); });
const now = (page: Page) => page.evaluate(() => Number(document.getAnimations().find((item) => item.id)?.currentTime ?? -1) % 13_200);
/** 그 시각으로 옮긴다. hold면 거기 세워 둔다. */
const seek = (page: Page, at: number, hold = false) => page.evaluate(({ time, stop }) => new Promise<void>((resolve) => {
  for (const item of document.getAnimations()) if (item.id) { if (stop) item.pause(); item.currentTime = time; }
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}), { time: at, stop: hold });
/** 표지가 붙은 요소의 지금 모습: 투명도와 화면에서의 자리. */
const look = (page: Page, name: string) => showcase(page).locator(`[data-m="${name}"]`).first().evaluate((element) => {
  const box = element.getBoundingClientRect();
  return { opacity: Number(getComputedStyle(element).opacity), x: box.x, y: box.y, width: box.width, height: box.height };
});

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', '화면 폭은 시험 안에서 정한다');
  if (!info.title.startsWith('로그인한 세션')) await fastEntryFixture(page, { user: null });
});

test('공지가 모이고, 눌러 열고, 이유와 요약이 쓰이고, 저장한 뒤 마감 알림이 온다', async ({ page }) => {
  // 첫 렌더링부터 재도록 열기 전에 관찰자를 단다.
  await page.addInitScript(() => {
    const state = window as unknown as { __cls: number };
    state.__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.__cls += (entry as unknown as { value: number }).value;
    }).observe({ type: 'layout-shift', buffered: true });
  });
  for (const size of [sizes[4], sizes[1]]) {
    await open(page, size);
    await seek(page, 100, true);
    expect((await look(page, 'row-0')).opacity).toBe(0);
    await seek(page, 500, true);
    expect((await look(page, 'row-0')).opacity).toBeGreaterThan((await look(page, 'row-2')).opacity);
    await seek(page, 1500, true);
    const top = await look(page, 'row-1');
    expect(top.opacity).toBe(1);
    await seek(page, 2350, true);
    expect((await look(page, 'row-1')).y).toBeLessThan(top.y - 30);
    // 누르는 순간 커서는 주인공 줄 위에 있고, 줄이 눌린다.
    await seek(page, 3700, true);
    const press = await look(page, 'press'), cursor = (await showcase(page).locator('[data-m="tap"]').boundingBox())!;
    expect(press.opacity).toBeGreaterThan(0.1);
    expect(cursor.y).toBeGreaterThanOrEqual(press.y);
    expect(cursor.y + (size.width < 960 ? cursor.height : 0)).toBeLessThanOrEqual(press.y + press.height);
    expect((await look(page, 'detail')).opacity * Number((await look(page, 'mark')).opacity)).toBe(0);
    // 이유가 먼저, 요약이 나중에 쓰인다(덮은 판의 너비가 줄어든다).
    await seek(page, 4450, true);
    expect((await look(page, 'reason')).width).toBeGreaterThan(50);
    await seek(page, 5550, true);
    expect((await look(page, 'reason')).width).toBeLessThan(1);
    expect((await look(page, 'summary-2')).width).toBeGreaterThan(50);
    await seek(page, 7900, true);
    expect((await look(page, 'summary-2')).width).toBeLessThan(1);
    // 저장 단추는 보이는 칸 안에 있고, 누른 뒤에 저장된 모양이 된다.
    await expect(showcase(page).locator('[data-m="saved"]')).toHaveCSS('opacity', '0');
    const frame = (await stage(page).locator('..').boundingBox())!, save = await look(page, 'saved');
    expect(save.y).toBeGreaterThanOrEqual(frame.y);
    expect(save.y + save.height).toBeLessThanOrEqual(frame.y + frame.height);
    await seek(page, 8600, true);
    await expect(showcase(page).locator('[data-m="saved"]')).toHaveCSS('opacity', '1');
    await expect(showcase(page).locator('[data-m="push"]')).toHaveCSS('opacity', '0');
    // 저장한 공지의 마감 알림: 게시판 머리말 없이 제목, 남은 날, 게시판. 뒤 화면도 그날(D-3) 것이다.
    await seek(page, 12_000, true);
    const push = showcase(page).locator('[data-m="push"]');
    await expect(push).toHaveCSS('opacity', '1');
    await expect(push.locator('p')).toHaveText(['겨울방학 소프트웨어 인턴 모집 안내지금', '마감까지 3일 남았어요', '소프트웨어학과 공지']);
    await expect(showcase(page).locator('[data-m="later"]')).toHaveCSS('opacity', '1');
    expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
  await expect(showcase(page).locator('[aria-live]')).toHaveCount(0);
  const captions = showcase(page).locator('.showcase-caption');
  await expect(captions).toHaveCount(3);
  await expect(captions.locator('b')).toHaveText(['모아보기', '맞춤 확인', '마감 알림']);
  await expect(captions.nth(1)).toContainText('내 학과·학년에 맞는지 AI가 이유와 함께 알려 줘요');
  await expect(captions.nth(2)).toContainText('저장한 공지는 마감\u00a0전에 알림으로 알려 줘요');
  await expect(showcase(page).locator('.showcase-caption[aria-hidden]')).toHaveCount(0);
  // 설명은 inert 바깥의 그림 하나에 둔다.
  await expect(showcase(page).getByRole('img', { name: /^성공 앱 예시 화면/ })).toHaveCount(1);
  await expect(stage(page).locator('> [inert]')).toHaveCount(1);
});

test('설명은 움직임을 따라 바뀌고 처음으로 돌아간다', async ({ page }) => {
  await open(page);
  for (const [at, value] of [[4150, '1'], [9550, '2'], [13_100, '0']] as const) {
    await seek(page, at);
    await scene(page, value);
  }
});

test('보이는 단추 없이, 기기를 누르면 그 자리에 멈추고 재생 표시가 뜨며, 다시 누르면 이어 간다', async ({ page }) => {
  await open(page);
  await expect(showcase(page).getByRole('radio')).toHaveCount(0);
  const hidden = (await toggle(page).boundingBox())!;
  expect(Math.max(hidden.width, hidden.height)).toBeLessThanOrEqual(1);
  await expect(page.locator('.showcase-paused')).toHaveCount(0);
  await seek(page, 8500);
  await stage(page).click();
  await expect(page.locator('.showcase-paused')).toBeVisible();
  const stopped = await now(page);
  await page.waitForTimeout(500);
  expect(await now(page)).toBe(stopped);
  await stage(page).click();
  await expect(page.locator('.showcase-paused')).toHaveCount(0);
  // 이어 가도 저장이 풀리거나 처음으로 돌아가지 않는다.
  await expect.poll(() => now(page)).toBeGreaterThan(stopped);
  await expect(showcase(page).locator('[data-m="saved"]')).toHaveCSS('opacity', '1');
});

test('마우스를 올려 두어도 계속 움직인다', async ({ page }) => {
  await open(page);
  await stage(page).hover();
  const before = await now(page);
  await page.waitForTimeout(400);
  expect(await now(page)).toBeGreaterThan(before + 200);
});

test('키보드 초점이 왔을 때만 단추가 보이고 그것으로 멈추고 다시 본다', async ({ page }) => {
  await open(page);
  for (let i = 0; i < 12 && !await toggle(page).evaluate((button) => button === document.activeElement); i++) await page.keyboard.press('Tab');
  await expect(toggle(page)).toBeFocused();
  await expect(toggle(page)).toHaveAccessibleName('예시 화면 멈추기');
  const box = (await toggle(page).boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  await page.keyboard.press('Enter');
  await expect(toggle(page)).toHaveAccessibleName('예시 화면 다시 보기');
  expect(await running(page)).toBe(false);
  await page.keyboard.press('Enter');
  await expect.poll(() => running(page)).toBe(true);
});

test('탭이 숨거나 예시가 화면 밖이면 멈춘다', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 420 });
  await page.goto('/');
  await stage(page).waitFor();
  await page.waitForTimeout(300);
  expect(await now(page)).toBe(0);
  await stage(page).evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect.poll(() => running(page)).toBe(true);
  const setHidden = (value: boolean) => page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  await setHidden(true);
  await expect.poll(() => running(page)).toBe(false);
  await setHidden(false);
  await expect.poll(() => running(page)).toBe(true);
});

test('움직임 줄이기에서도 이야기는 돌고, 화면이 다가가거나 옆으로 밀리지 않는다', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const size of [sizes[4], sizes[1]]) {
    await open(page, size);
    await seek(page, 0, true);
    const camera = await look(page, 'camera');
    await seek(page, 3850, true);
    const detail = await look(page, 'detail');
    expect(detail.opacity).toBeGreaterThan(0);
    expect(detail.opacity).toBeLessThan(1);
    await seek(page, 7000, true);
    const later = await look(page, 'detail');
    expect([later.x, later.opacity]).toEqual([detail.x, 1]);
    expect(await look(page, 'camera')).toEqual(camera);
    await seek(page, 12_000, true);
    await expect(showcase(page).locator('[data-m="push"]')).toHaveCSS('opacity', '1');
  }
  // 보는 중에 설정을 바꾸면 그 시각에서 이어 간다.
  await seek(page, 6000);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect.poll(() => page.evaluate(() => document.getAnimations().some((item) => item.id === 'camera' && item.playState === 'running'))).toBe(true);
  expect(await now(page)).toBeGreaterThanOrEqual(6000);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`로그인 단추와 가입 조건이 첫 화면에 보이고 가로로 넘치지 않는다 (${scheme})`, async ({ page }) => {
    test.setTimeout(150_000);
    await page.emulateMedia({ colorScheme: scheme });
    const caps = process.env.CAPS;
    for (const size of sizes) {
      await page.setViewportSize(size);
      await page.goto('/');
      await expect(google(page)).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await stage(page).waitFor();
      await seek(page, 1500, true);
      const bottom = async (selector: ReturnType<typeof google>) => { const box = (await selector.boundingBox())!; return box.y + box.height; };
      expect(await bottom(google(page))).toBeLessThanOrEqual(size.height);
      await expect(page.locator('.signup-terms')).toContainText(RULE);
      await expect(page.locator('.signup-terms')).toContainText(AGE);
      await expect(page.locator('.signup-terms > span').last()).toHaveText(`로그인하면 이용약관에 동의하게 돼요 · ${AGE}`);
      expect(await bottom(page.locator('.signup-terms'))).toBeLessThanOrEqual(size.height);
      const overflow = await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight]);
      expect(overflow[0]).toBeLessThanOrEqual(0);
      if (size.width === 1440) expect(overflow[1]).toBeLessThanOrEqual(0);
      // 휴대폰에서는 휴대폰만, PC에서는 노트북만 보인다.
      await expect(page.locator('.showcase-phone')).toHaveCount(size.width < 960 ? 1 : 0);
      await expect(page.locator('.showcase-laptop')).toHaveCount(size.width < 960 ? 0 : 1);
      const device = (await page.locator('.showcase-phone, .showcase-laptop').boundingBox())!;
      // 로고, 제목, 단추, 가입 조건, 모집 공고, 바닥 안내가 같은 왼쪽 선에서 시작한다.
      const lefts = await page.evaluate(() => {
        const textLeft = (element: Node) => { const range = document.createRange(); range.selectNodeContents(element); return range.getBoundingClientRect().left; };
        const button = (name: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === name)!;
        return [document.querySelector('h1')!.getBoundingClientRect().left, button('Google로 계속하기').getBoundingClientRect().left,
          ...[...document.querySelectorAll('.signup-terms > span')].map(textLeft), textLeft(button('동아리·학회 모집 공고 올리기')), textLeft(document.querySelector('.site-note p')!), textLeft(document.querySelector('.site-note a')!.firstChild!)];
      });
      expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1);
      // 동의 문장은 두 줄이고 각각 한 줄에 들어간다.
      const lines = await page.locator('.signup-terms > span').evaluateAll((spans) => spans.map((span) => span.getBoundingClientRect().height));
      expect(lines).toEqual([20, 20]);
      for (const link of [page.getByRole('link', { name: '이용약관' }), page.getByRole('link', { name: '개인정보 처리방침' })]) {
        const box = (await link.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      }
      const club = (await page.getByRole('button', { name: '동아리·학회 모집 공고 올리기' }).boundingBox())!;
      if (size.width < 960) {
        // 휴대폰에서는 Google 단추와 기기 사이에 그 두 줄뿐이고, 예시 윗부분이 첫 화면에 걸친다.
        const between = await page.evaluate(() => {
          const top = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Google로 계속하기')!.getBoundingClientRect().bottom;
          const end = document.querySelector('.showcase-stage')!.getBoundingClientRect().top;
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          const outside: string[] = [];
          while (walker.nextNode()) {
            const node = walker.currentNode, range = document.createRange();
            range.selectNodeContents(node);
            const box = range.getBoundingClientRect();
            if (node.textContent!.trim() && box.height && box.top >= top && box.bottom <= end && !node.parentElement!.closest('.signup-terms, .showcase-stage')) outside.push(node.textContent!);
          }
          return outside;
        });
        expect(between).toEqual([]);
        const terms = (await page.locator('.signup-terms').boundingBox())!;
        expect(terms.y - await bottom(google(page))).toBeGreaterThanOrEqual(12);
        expect(device.y - (terms.y + terms.height)).toBeGreaterThanOrEqual(20);
        expect(device.y - (terms.y + terms.height)).toBeLessThanOrEqual(28);
        expect(device.y).toBeLessThan(size.height);
        // 장면 설명과 모집 공고 단추는 기기 아래, 처리방침은 맨 아래.
        const caption = (await showcase(page).locator('.showcase-caption').first().boundingBox())!;
        // 기기는 아래가 잘려 보이므로 잘라 보이는 칸의 끝과 견준다.
        const frame = (await stage(page).locator('..').boundingBox())!;
        expect(caption.y).toBeGreaterThanOrEqual(frame.y + frame.height);
        expect(club.y).toBeGreaterThanOrEqual(caption.y + caption.height);
        expect((await page.getByRole('link', { name: '개인정보 처리방침' }).boundingBox())!.y).toBeGreaterThanOrEqual(club.y + club.height);
      } else {
        expect(club.y).toBeGreaterThanOrEqual(await bottom(page.locator('.signup-terms')));
        const column = (await google(page).boundingBox())!;
        expect(column.x + column.width).toBeLessThan(device.x);
        expect(device.x + device.width).toBeLessThanOrEqual(size.width);
        // 화면의 양 끝은 장면 설명 세 칸의 양 끝과 같다.
        const spots = await showcase(page).locator('.showcase-caption').evaluateAll((list) => list.map((item) => item.getBoundingClientRect()).flatMap((box) => [box.left, box.right]));
        expect(Math.abs(Math.min(...spots) - device.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(Math.max(...spots) - device.x - device.width)).toBeLessThanOrEqual(1);
        for (const caption of await showcase(page).locator('.showcase-caption').all()) {
          const box = (await caption.boundingBox())!;
          expect(box.y).toBeGreaterThanOrEqual(device.y + device.height);
          expect(box.y + box.height).toBeLessThanOrEqual(size.height);
        }
      }
      // 화면에 걸친 그림은 모두 받아졌다.
      await expect.poll(() => showcase(page).locator('img').evaluateAll((list) => list.every((image) => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
      await expect.poll(() => showcase(page).locator('img[src^="showcase/"]').evaluateAll((list, dark) => list.every((image) => (image as HTMLImageElement).currentSrc.includes(dark ? '-dark' : '-light')), scheme === 'dark')).toBe(true);
      if (caps) {
        if (size.width < 960) await page.screenshot({ path: `${caps}/${size.width}-${scheme}-full.png`, fullPage: true });
        await stage(page).evaluate((element) => { if (innerWidth < 960) element.scrollIntoView({ block: 'start' }); });
        for (const [index, at] of [1500, 6850, 12_000].entries()) {
          if (index === 0) await page.evaluate(() => scrollTo(0, 0));
          if (size.width < 960 && index > 0) await stage(page).evaluate((element) => element.scrollIntoView({ block: 'end' }));
          await seek(page, at);
          await page.waitForTimeout(200);
          await page.screenshot({ path: `${caps}/${size.width}-${scheme}-${index + 1}.png` });
        }
      }
    }
  });
}

test('휴대폰 폭에서는 PC용 그림을 받지 않고, 고른 테마의 그림을 쓴다', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/showcase/')) requested.push(new URL(request.url()).pathname.split('/').at(-1)!); });
  await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(sizes[1]);
  await page.goto('/');
  await stage(page).scrollIntoViewIfNeeded();
  await expect.poll(() => requested.length).toBe(5);
  await page.waitForLoadState('networkidle');
  expect(requested.sort()).toEqual(['phone-dday-dark.webp', 'phone-detail-dark.webp', 'phone-list-dark.webp', 'phone-rows-dark.webp', 'phone-save-dark.webp']);
});

test('다가간 동안 상세 칸은 잘리지 않고, 화면 끝 너머가 드러나지 않는다', async ({ page }) => {
  await open(page, sizes[4]);
  const view = (await page.locator('.showcase-camera').locator('..').boundingBox())!;
  for (const at of [4850, 6500, 7900]) {
    await seek(page, at, true);
    const camera = await look(page, 'camera');
    expect(camera.width / view.width).toBeCloseTo(1.55, 1);
    expect(camera.x).toBeLessThanOrEqual(view.x + 1);
    expect(camera.y).toBeLessThanOrEqual(view.y + 1);
    expect(camera.x + camera.width).toBeGreaterThanOrEqual(view.x + view.width - 1);
    expect(camera.y + camera.height).toBeGreaterThanOrEqual(view.y + view.height - 1);
    const pane = (await showcase(page).locator('.showcase-detail > div').boundingBox())!;
    expect(pane.x).toBeGreaterThanOrEqual(view.x);
    expect(pane.x + pane.width).toBeLessThanOrEqual(view.x + view.width + 1);
  }
});

test('설치 앱의 제목 막대가 있어도 맨 아래 링크까지 내려간다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto('/');
  await stage(page).waitFor();
  await page.addStyleTag({ content: ':root { --wco-h: 33px } body { padding-top: 33px !important }' });
  await page.mouse.move(600, 300);
  await page.mouse.wheel(0, 5000);
  await expect(page.getByRole('link', { name: '오픈소스' })).toBeInViewport({ ratio: 1 });
});

test('낮은 창과 확대(좁은 폭)에서도 맨 아래 링크까지 내려가고, 단추가 잘리지 않는다', async ({ page }) => {
  for (const size of [{ width: 720, height: 450 }, { width: 900, height: 700 }, { width: 959, height: 600 }, { width: 960, height: 600 }, { width: 1080, height: 520 }, { width: 1280, height: 560 }]) {
    await page.setViewportSize(size);
    await page.goto('/');
    await stage(page).waitFor();
    await page.mouse.move(size.width / 2, size.height / 2);
    // 위가 잘려 시작하지 않는다.
    expect((await page.getByRole('heading', { level: 1 }).boundingBox())!.y).toBeGreaterThanOrEqual(0);
    await google(page).scrollIntoViewIfNeeded();
    await expect(google(page)).toBeInViewport({ ratio: 1 });
    await page.mouse.wheel(0, 5000);
    for (const item of [page.getByRole('link', { name: '오픈소스' }), page.locator('.site-note p')]) await expect(item).toBeInViewport({ ratio: 1 });
  }
});

test('그림을 못 받아도 기기 틀과 글은 남는다', async ({ page }) => {
  await page.route('**/showcase/*', (route) => route.abort());
  await page.setViewportSize(sizes[4]);
  await page.goto('/');
  await expect(page.locator('.showcase-laptop')).toBeVisible();
  await expect(showcase(page).locator('.showcase-caption')).toHaveCount(3);
  const box = (await stage(page).boundingBox())!;
  expect(box.height).toBeGreaterThan(300);
});

test.describe('설치 배너가 뜬 휴대폰', () => {
  test.use({ userAgent: IPHONE });
  test('예시와 단추를 덮지 않고 예시 아래에 놓이며, 닫으면 사라진다', async ({ page }) => {
    await page.setViewportSize(sizes[0]);
    await page.goto(`/?${rejectedParams}`);
    const banner = page.getByRole('region', { name: '앱 설치' });
    await expect(banner).toBeVisible();
    await expect(page.getByRole('alert')).toHaveText(BLOCKED);
    const top = (await banner.boundingBox())!.y;
    for (const item of [google(page), page.getByRole('alert'), page.locator('.signup-terms'), stage(page).locator('..'), page.getByRole('button', { name: '동아리·학회 모집 공고 올리기' })]) {
      const box = (await item.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(top);
    }
    await banner.scrollIntoViewIfNeeded();
    await banner.getByRole('button', { name: '확인했어요' }).click();
    await expect(banner).toHaveCount(0);
  });
});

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

test('거절 안내가 떠도 제목과 Google 단추 자리가 움직이지 않는다', async ({ page }) => {
  for (const size of sizes) {
    await page.setViewportSize(size);
    const spots: unknown[] = [];
    for (const path of ['/', `/?${rejectedParams}`]) {
      await page.goto(path);
      if (path !== '/') await expect(page.getByRole('alert')).toHaveText(BLOCKED);
      await page.evaluate(() => document.fonts.ready);
      spots.push([await page.getByRole('heading', { level: 1 }).boundingBox(), await google(page).boundingBox()]);
      // 거절 안내가 학교 계정 조건을 말하므로 같은 문장은 한 번만 있다.
      await expect(page.getByText('@g.skku.edu')).toHaveCount(1);
      await expect(page.locator('.signup-terms')).toContainText(AGE);
      if (path !== '/') {
        const alert = (await page.getByRole('alert').boundingBox())!;
        expect(alert.y + alert.height).toBeLessThanOrEqual(size.height);
        if (process.env.CAPS) await page.screenshot({ path: `${process.env.CAPS}/${size.width}-rejected.png` });
      }
    }
    expect(spots[1]).toEqual(spots[0]);
  }
});

test('로그인한 세션이 있으면 거절 주소로 와도 로그인 화면과 오류가 뜨지 않는다', async ({ page }) => {
  await fastEntryFixture(page);
  await page.goto(`/?${rejectedParams}`);
  await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
  await expect(google(page)).toHaveCount(0);
  await expect(page.getByText(BLOCKED)).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).searchParams.has('error_description')).toBe(false);
});

test('공유 링크에서 거절되면 시트에 안내가 뜨고, 닫으면 사라진 채 다시 열리지 않는다', async ({ page }) => {
  await page.goto(`${deepLink()}&${rejectedParams}`);
  const panel = page.getByRole('region', { name: '로그인 안내' });
  await expect(panel.getByRole('alert')).toHaveText(BLOCKED);
  expect(new URL(page.url()).searchParams.has('error_description')).toBe(false);
  expect(new URL(page.url()).searchParams.has('notice')).toBe(true);
  await panel.getByRole('button', { name: '다음에 할게요' }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText(BLOCKED)).toHaveCount(0);
  await page.setViewportSize(sizes[1]);
  await page.waitForTimeout(1000);
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(page.getByText(BLOCKED)).toHaveCount(0);
});

test('취소 같은 다른 오류는 문구 없이 주소만 지운다', async ({ page }) => {
  await page.goto('/?error=access_denied&error_description=User+denied+%3Cb%3Ex%3C%2Fb%3E');
  await expect(google(page)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).search).toBe('');
});

test.describe('새 버전', () => {
  const ready = (page: Page) => page.evaluate(() => (window as unknown as { testWorker: { onNeedRefresh(): void } }).testWorker.onNeedRefresh());
  test.beforeEach(({ page }) => page.route(/virtual:pwa-register/, (route) => route.fulfill({ contentType: 'text/javascript', body: 'export function registerSW(options) { window.testWorker = options; }' })));

  test('로그인 화면에서는 누르지 않아도 한 번만 바로 바뀐다', async ({ page }) => {
    await page.goto('/');
    await stage(page).waitFor();
    const loaded = page.waitForEvent('load');
    await ready(page);
    await loaded;
    await stage(page).waitFor();
    let again = 0;
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) again += 1; });
    await ready(page);
    await page.waitForTimeout(800);
    expect(again).toBe(0);
  });

  test('거절 안내를 읽는 중에는 바꾸지 않는다', async ({ page }) => {
    await page.goto(`/?${rejectedParams}`);
    await expect(page.getByRole('alert')).toHaveText(BLOCKED);
    await ready(page);
    await page.waitForTimeout(800);
    await expect(page.getByRole('alert')).toHaveText(BLOCKED);
    // 탭이 숨어도 마찬가지다.
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(500);
    await expect(page.getByRole('alert')).toHaveText(BLOCKED);
  });
});
