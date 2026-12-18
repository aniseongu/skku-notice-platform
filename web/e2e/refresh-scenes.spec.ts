import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// 새로고침 직후부터 목록이 안정될 때까지 "장면"(제목·로딩 문구·로그인 화면·목록·개수·머리줄)이 바뀌는 순서를 프레임마다 기록한다.
export const WIDTHS = [
  { name: '360', width: 360, height: 740 }, { name: '412', width: 412, height: 900 },
  { name: '768', width: 768, height: 1024 }, { name: '1024', width: 1024, height: 768 }, { name: '1440', width: 1440, height: 900 },
];

async function mockAccount(page: Page, waitingIds: string[]) {
  await page.route('**/src/auth.ts*', (route) => route.fulfill({ contentType: 'application/javascript', body: `
    const session = () => ({ user: { id: 'a', user_metadata: {} } });
    const chain = (result) => { const q = new Proxy({}, { get(_, prop) { if (prop === 'then') return (resolve, reject) => Promise.resolve(result).then(resolve, reject); return () => q; } }); return q; };
    const query = (table) => {
      const result = () => table === 'user_profiles' ? {data: null, error: {message: 'unavailable'}} : table === 'user_source_subscriptions' ? {data: [{source_id: 'skku-notice01'}], error: null} : {data: [], error: null};
      const q = new Proxy({}, { get(_, prop) { if (prop === 'then') return (resolve) => { const d = Number(localStorage.getItem('rpc-delay') || 0); setTimeout(() => resolve(result()), d); }; if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(result()); return () => q; } });
      return q;
    };
    export const authClient = { auth: { onAuthStateChange(cb) { setTimeout(() => cb('INITIAL_SESSION', session()), Number(localStorage.getItem('rpc-delay') || 0)); return {data: {subscription: {unsubscribe() {}}}}; }, getSession: async () => ({data: {session: session()}}), signOut: async () => ({error: null}) },
      from: query,
      rpc: (name) => { if (name === 'my_ai_waiting_notices') return (async () => { const d = Number(localStorage.getItem('rpc-delay') || 0); if (d) await new Promise((r) => setTimeout(r, d)); return {data: ${JSON.stringify(waitingIds)}, error: null}; })(); return chain({data: [], error: null}); },
      functions: {invoke: async () => ({data: null, error: null})} };
  ` }));
}

type Frame = { t: number; title: string; scene: string; y: number; counts: string; head: string };

// 프레임마다 화면 구성을 한 줄 요약으로 만들어 바뀐 순간만 남긴다.
const RECORDER = `(() => {
  const frames = []; let last = ''; const t0 = performance.now();
  const snap = () => {
    const app = document.getElementById('app');
    const text = (app && app.innerText || '').replace(/\\s+/g, ' ').trim();
    const rows = document.querySelectorAll('notice-rows-screen a.row').length;
    const status = [...document.querySelectorAll('[role=status]')].map((e) => (e.className.includes('invisible') ? '(숨김)' : '') + e.textContent.trim().slice(0, 30)).join('|');
    const login = /Google/.test(text) && /로그인|계속/.test(text) && !rows;
    const loading = !!document.querySelector('.min-h-dvh [role=status]') && !rows;
    const body = !!document.querySelector('[data-seo-body], .seo-body, noscript + *') ;
    const scene = (login ? '로그인화면' : loading ? '불러오기문구' : rows ? '목록' : text ? '기타' : '빈배경') + (rows ? '(' + rows + '행)' : '');
    const tabs = [...document.querySelectorAll('[role=tab], nav button, nav a')].map((e) => e.textContent.trim().replace(/\\s+/g, '')).filter(Boolean).join(',').slice(0, 80);
    const head = (document.querySelector('.updated') ? [...document.querySelectorAll('.updated')].map((e) => e.textContent.trim()).join(' ') : '').slice(0, 60) + (status ? ' [' + status + ']' : '');
    const first = document.querySelector('notice-rows-screen a.row');
    const y = first ? Math.round(first.getBoundingClientRect().top) : -1;
    const key = [document.title, scene, y, tabs, head, text.length > 0 && !rows && !loading && !login ? text.slice(0, 40) : ''].join('§');
    if (key !== last) { last = key; frames.push({ t: Math.round(performance.now() - t0), title: document.title, scene, y, counts: tabs, head }); }
  };
  const tick = () => { snap(); requestAnimationFrame(tick); };
  requestAnimationFrame(tick); window.__frames = frames;
})()`;

export async function record(page: Page, opts: { cache: boolean; delay?: number; scheme: 'light' | 'dark'; size: { width: number; height: number } }) {
  const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
  const list = Array.isArray(feed) ? feed : feed.notices;
  await page.setViewportSize(opts.size);
  await page.emulateMedia({ colorScheme: opts.scheme });
  await page.route('**/notices.json*', async (route) => { const r = await route.fetch(); const j = await r.json(); j.generated_at = new Date(Date.now() - 600000).toISOString(); await route.fulfill({ response: r, json: j }); });
  await mockAccount(page, list.slice(0, 3).map((n: { id: string }) => n.id));
  await page.addInitScript(() => { localStorage.setItem('platform:onboarded:a', '1'); });
  await page.goto('/?api=sample/api/v1');
  const rows = page.locator('notice-rows-screen a.row');
  await expect(rows.first()).toBeVisible();
  if (opts.cache) await page.waitForFunction(async () => { const { loadListCache } = await import('/src/list-cache.ts'); return !!(await loadListCache('a'))?.aiWaiting; });
  else await page.evaluate(async () => { const { clearListCache } = await import('/src/list-cache.ts'); await clearListCache('a'); });
  await page.evaluate((d) => localStorage.setItem('rpc-delay', String(d)), opts.delay ?? 600);
  await page.addInitScript(RECORDER);
  await page.reload();
  await page.waitForTimeout(3500);
  return await page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
}

test('장면 기록(보고용)', async ({ browser }, info) => {
  test.skip(!process.env.SCENES, 'SCENES=1 일 때만 표를 찍는다');
  test.setTimeout(240000);
  void info;
  const out: string[] = [];
  for (const size of WIDTHS) for (const scheme of ['light', 'dark'] as const) for (const cache of [true, false]) {
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    const frames = await record(page, { cache, scheme, size });
    await ctx.close();
    out.push(`## ${size.name} ${scheme} cache=${cache}`, ...frames.map((f) => `${f.t}ms | ${f.title} | ${f.scene} | y=${f.y} | ${f.head} | ${f.counts}`));
  }
  console.log(out.join('\n'));
});

// 로그인 사용자의 새로고침: 빈 배경 → 짧은 불러오기 문구 한 가지 → 최종 목록. 중간에 다른 문구·로그인 화면·제목 변화·자리 이동이 없어야 한다.
for (const size of WIDTHS) for (const scheme of ['light', 'dark'] as const) for (const cache of [true, false]) {
  test(`refresh shows one loading state then the final list (${size.name} ${scheme} cache=${cache})`, async ({ browser }, info) => {
    test.skip(info.project.name !== 'desktop', '화면 폭은 이 시험이 직접 정한다');
    test.setTimeout(60000);
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    const frames = await record(page, { cache, scheme, size });
    await ctx.close();
    const kinds = frames.map((f) => f.scene.replace(/\(.*\)/, ''));
    const unique = kinds.filter((k, i) => i === 0 || k !== kinds[i - 1]);
    const allowed = ['빈배경', '불러오기문구', '목록'];
    expect(unique, JSON.stringify(frames.map((f) => [f.t, f.scene, f.head]))).toEqual(allowed.filter((a) => unique.includes(a)));
    expect(unique.at(-1)).toBe('목록');
    expect(new Set(frames.map((f) => f.title))).toEqual(new Set(['성공']));
    const list = frames.filter((f) => f.scene.startsWith('목록'));
    expect(new Set(list.map((f) => f.y)).size).toBe(1);
    expect(new Set(list.map((f) => f.counts)).size).toBe(1);
    expect(new Set(list.map((f) => f.scene)).size).toBe(1);
    // 첫 목록 프레임에 개수·AI 확인 전 문구가 이미 들어 있다(나중에 나타나 아래를 밀지 않는다).
    expect(list[0].head).toContain('AI 확인 전 3건');
  });
}

// 독립 평가용 캡처(CAPS=<폴더>일 때만): 새로고침 직후·중간·끝 프레임, 캐시 없음.
test('새로고침 프레임 캡처(평가용)', async ({ browser }, info) => {
  test.skip(!process.env.CAPS || info.project.name !== 'desktop', 'CAPS 폴더가 있을 때만');
  test.setTimeout(240000);
  for (const size of WIDTHS) for (const scheme of ['light', 'dark'] as const) {
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    const feed = JSON.parse(readFileSync('sample/api/v1/notices.json', 'utf8'));
    const list = Array.isArray(feed) ? feed : feed.notices;
    await page.setViewportSize(size); await page.emulateMedia({ colorScheme: scheme });
    await mockAccount(page, list.slice(0, 3).map((n: { id: string }) => n.id));
    await page.addInitScript(() => { localStorage.setItem('platform:onboarded:a', '1'); });
    await page.goto('/?api=sample/api/v1');
    await expect(page.locator('notice-rows-screen a.row').first()).toBeVisible();
    await page.evaluate(async () => { const { clearListCache } = await import('/src/list-cache.ts'); await clearListCache('a'); localStorage.setItem('rpc-delay', '1500'); });
    const reload = page.reload({ waitUntil: 'commit' });
    const t0 = Date.now();
    for (const [label, at] of [['a-first', 150], ['b-loading', 1200], ['c-mid', 2200], ['d-final', 4200]] as const) {
      await page.waitForTimeout(Math.max(0, at - (Date.now() - t0)));
      await page.screenshot({ path: `${process.env.CAPS}/${process.env.TAG ?? 'after'}-${size.name}-${scheme}-${label}.png` }).catch(() => {});
    }
    await reload.catch(() => {}); await ctx.close();
  }
});
