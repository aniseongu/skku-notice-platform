// 로그인 화면 예시(public/showcase/*.webp)를 우리 앱을 직접 찍어 만든다. 공지·판정은 모두 지어낸 것이고 운영 데이터는 쓰지 않는다.
// 같은 화면·지어낸 공지로 PWA 설치 창의 미리보기(public/screenshots/phone.png, desktop.png)도 다시 만든다.
// 실행(web/에서): node scripts/capture-showcase.mjs   (Pillow가 있는 Python은 PYTHON=... 로 바꿀 수 있다)
// 화면을 고쳐 다시 찍으면 src/login-showcase.tsx의 그림 주소 `?v=`를 올린다. 움직임이 짚는 자리(줄, 이유, 요약, 저장 단추)는 src/showcase-spots.ts에 저절로 적힌다.
import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'public/showcase');
const port = 5197;
const base = `http://127.0.0.1:${port}`;
const python = process.env.PYTHON ?? join(homedir(), '.venvs/docs/bin/python');
const NOW = '2027-01-01T10:00:00+09:00';
const USER = 'showcase';

// 신규 회원이 실제로 보는 탭이 나오게 학교 게시판에 인턴·동아리 출처를 더한다. 현장실습 탭은 공고가 있을 때만 나와서 뺐다. 동아리(club-campus)는 가입하면 기본 구독이다.
const sources = [
  ['skku-notice01', '성대 공지'], ['cse-notice', '소프트웨어학과 공지'], ['sw-college', '소프트웨어융합대학 공지'],
  ['skku-career-intern', '학생인재개발팀 인턴', { external: true }], ['linkareer-intern', '링커리어', { external: true }],
  ['club-campus', '동아리·학회', { club: true }],
].map(([id, name, kind]) => ({ id, name, url: 'https://www.skku.edu/example', last_success_at: '2027-01-01T09:30:00+09:00', external: false, coop: false, club: false, shared_board: false, ...kind }));
const SUBSCRIBED = ['skku-notice01', 'cse-notice', 'sw-college', 'club-campus'];

const day = (date) => `${date}T23:59:00+09:00`;
const make = (source, no, title, category, posted, deadline, verdict, reason) => ({
  verdict, reason,
  row: { id: `${source}/${no}`, source_id: source, article_no: String(no), title, category, url: 'https://www.skku.edu/example', posted_on: posted, pinned: false,
    deadline: deadline && day(deadline), first_seen: `${posted}T09:00:00+09:00`, changed_at: null, change_kind: null, previous_title: null, dup_key: null, dup_text_key: null },
});
const HERO = make('cse-notice', 9, '겨울방학 소프트웨어 인턴 모집 안내', '채용/모집', '2027-01-01', '2027-01-15', 'relevant', '소프트웨어학과 학생이 지원할 수 있어요');
const notices = [
  HERO,
  make('skku-notice01', 8, '1학기 성균 리더십 장학생 선발 안내', '장학', '2027-01-01', '2027-01-13', 'relevant', '3학년 재학생이 신청할 수 있어요'),
  make('sw-college', 7, '학부생 연구 프로그램 참가자 모집', '행사/세미나', '2027-01-01', '2027-01-08', 'relevant', '소프트웨어융합대학 학부생이 대상이에요'),
  make('skku-notice01', 6, '해외 단기 탐방 지원 장학 신청', '장학', '2027-01-01', '2027-01-20', 'maybe', '어학 성적 기준을 확인해 주세요'),
  make('cse-notice', 5, '캡스톤 작품 전시회 안내', '행사/세미나', '2027-01-01', '2027-01-06', 'relevant', '소프트웨어학과 재학생이 볼 수 있어요'),
  make('skku-notice01', 4, '진로 설계 겨울 특강 참가 신청', '행사/세미나', '2026-12-30', '2027-01-05', 'relevant', '전체 재학생이 신청할 수 있어요'),
  make('sw-college', 3, '오픈소스 기여 멘토링 참여 학생 모집', '채용/모집', '2026-12-29', '2027-01-11', 'maybe', '선발 조건을 확인해 주세요'),
  make('skku-notice01', 2, '도서관 겨울방학 이용 시간 안내', '일반', '2026-12-29', null, 'relevant', '모든 재학생에게 해당해요'),
  make('cse-notice', 1, '전공 실습실 사용 신청 안내', '학사', '2026-12-28', '2027-01-22', 'relevant', '소프트웨어학과 재학생이 대상이에요'),
];
// 다른 탭은 개수만 보인다. 회사·동아리 이름 없이 지어낸 제목만 쓴다.
for (const [source, category, titles] of [
  ['skku-career-intern', null, ['백엔드 개발 체험형 인턴', '데이터 분석 인턴', '서비스 기획 인턴', '웹 프런트엔드 인턴']],
  ['linkareer-intern', null, ['모바일 앱 개발 인턴', 'AI 서비스 개발 인턴', '품질 검증 인턴', '정보 보안 인턴']],
  ['club-campus', '중앙동아리', ['개발 동아리 신입 부원 모집', '사진 동아리 신입 부원 모집', '밴드 동아리 보컬 모집', '독서 학회 신입 학회원 모집', '창업 학회 신입 학회원 모집', '봉사 동아리 신입 부원 모집']],
]) titles.forEach((title, i) => notices.push(make(source, 100 + i, title, category, '2026-12-29', `2027-01-${String(12 + i).padStart(2, '0')}`, 'relevant', '소프트웨어학과 3학년이 지원할 수 있어요')));
const SUMMARY = '서울 사무실에서 8주 동안 개발해요\n3학년 이상 재학생이 지원할 수 있어요\n1월 15일까지 이력서를 내면 돼요';
const BODY = '<p>겨울방학 동안 함께 개발할 인턴을 모집합니다.</p><p>근무 기간은 8주이며, 지원서는 학과 누리집에서 받습니다.</p>';

const session = { access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: 4102444800,
  user: { id: USER, aud: 'authenticated', role: 'authenticated', email: 'example@g.skku.edu', app_metadata: {}, user_metadata: { name: '예시' }, created_at: '2026-01-01T00:00:00Z' } };

/** 알림이 오는 날(마감 3일 전 아침). 이날의 화면은 마지막 수집 시각도 같이 옮긴다. */
const LATER = '2027-01-12T09:41:00+09:00';

async function mock(page, state) {
  await page.route('https://www.skku.edu/**', (route) => route.abort());
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const name = url.pathname.split('/').at(-1);
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': '*' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const filter = url.searchParams.get('notice_id')?.slice(3);
    let result = [];
    if (name === 'platform_sources') result = state.later ? sources.map((s) => ({ ...s, last_success_at: '2027-01-12T09:30:00+09:00' })) : sources;
    else if (name === 'platform_notices') result = notices.map((n) => n.row);
    else if (name === 'notice_feed_signature') result = [{ total: notices.length, latest: NOW }];
    else if (name === 'get_notice_body') result = [{ id: HERO.row.id, body: '', body_html: BODY, attachments: [], images: [], fetched_at: NOW, body_private: false }];
    else if (name === 'user_source_subscriptions') result = SUBSCRIBED.map((source_id) => ({ source_id, notifications_enabled: source_id !== 'club-campus' }));
    else if (name === 'user_profiles') result = [{ programs: [{ college: '소프트웨어융합대학', department: '소프트웨어학과' }], year: 3, semester: 1, enrollment_status: '재학', military_service: '해당 없음',
      onboarded_at: '2026-01-01T00:00:00Z', admission_year: 2025, university_3p_internship_selected: false, dept_internship_done: true, university_3p_internship_done: true, interests: '', wants: '', avoids: '' }];
    else if (name === 'user_byok_keys') result = [{ key_hint: 'demo', model: 'example', used_today: 0 }];
    else if (name === 'user_ai_preferences') result = [{ ai_enabled: true }];
    else if (name === 'user_notice_judgments') result = notices.filter((n) => !filter || n.row.id === filter)
      .map((n) => ({ notice_id: n.row.id, verdict: n.verdict, reason: n.reason, model: 'example', summary: null, deadline: n.row.deadline, deadline_kind: n.row.deadline ? '마감' : null, updated_at: NOW }));
    else if (name === 'user_notice_summaries') result = [{ notice_id: HERO.row.id, summary: SUMMARY, deadline: HERO.row.deadline, deadline_kind: '마감' }].filter((s) => !filter || s.notice_id === filter);
    else if (name === 'my_notice_interests') result = [{ notice_id: HERO.row.id, words: ['인턴'] }];
    else if (name === 'my_ai_waiting_notices') result = [];
    else if (name === 'set_notice_saved_v2') result = 1;
    else if (name === 'user_opportunities') {
      // 저장하면 앱이 진행 상태도 만든다. 만든 뒤에는 그 기록을 돌려준다(한 건 조회는 객체로 받는다).
      if (request.method() === 'POST') state.recorded = true;
      const row = { notice_id: HERO.row.id, title: HERO.row.title, url: null, board: null, deadline: HERO.row.deadline, status: 'interested', note: null, created_at: NOW, updated_at: NOW };
      result = (request.headers().accept ?? '').includes('pgrst.object') ? row : state.recorded ? [row] : [];
    }
    else if (name === 'my_byok_backfill_count' || name === 'my_notice_save_counts') result = 0;
    else if (url.pathname.includes('/rpc/')) result = null;
    if (Array.isArray(result) && request.headers().accept?.includes('vnd.pgrst.object')) result = result[0] ?? null;
    return route.fulfill({ headers, json: result });
  });
}

async function shoot(browser, { kind, width, height, scheme, raw, scale = 2 }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: scheme, locale: 'ko-KR', timezoneId: 'Asia/Seoul', reducedMotion: 'reduce', serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(NOW));
  const state = { later: false, recorded: false };
  const at = (box) => [box.x / width, box.y / height, box.width / width, box.height / height].map((n) => +(n * 100).toFixed(3));
  const spot = (name, value) => { if (spots[kind] && scheme === 'light') spots[kind][name] = value; };
  await mock(page, state);
  await page.addInitScript(({ value, id }) => {
    Reflect.deleteProperty(window, 'PushManager');
    localStorage.setItem('sb-mock-admin-auth-token', value);
    for (const key of ['policy-seen', 'policy-gateway-seen']) localStorage.setItem(`platform:user:${id}:${key}`, '2027-01-01');
    localStorage.setItem(`platform:onboarded:${id}`, '1');
  }, { value: JSON.stringify(session), id: USER });
  await page.goto(`${base}/`);
  const rows = page.locator('notice-rows-screen a.row');
  await rows.first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  // 노트북 예시는 높이를 마지막 줄 끝에 맞춘다. 비어 있는 관심 키워드 묶음을 접어야 아래 '설정'이 잘리지 않는다.
  const foldKeywords = async () => {
    const group = page.getByRole('button', { name: /^관심 키워드/ }).first();
    if (await group.getAttribute('aria-expanded') !== 'false') await group.click();
  };
  const checkNotice = async (name) => {
    // 모의 응답이 빠지면 오류 안내가 그림에 그대로 찍힌다. 그런 그림은 만들지 않는다.
    if (await page.getByText('못했습니다').filter({ visible: true }).count()) throw new Error(`${kind}-${name}-${scheme}: 오류 안내가 화면에 떠 있어요`);
  };
  const save = async (name) => {
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.waitForTimeout(600);
    await checkNotice(name);
    await page.screenshot({ path: join(raw, `${kind}-${name}-${scheme}.png`) });
  };
  if (kind === 'pc') await foldKeywords();
  await save('list');
  if (!kind.startsWith('install')) {
    // 목록만 길게 찍는다: 줄이 하나씩 들어오고 아래로 내려가는 장면에 쓴다. 날짜 줄은 바로 아래 공지와 한 조각이다.
    await page.setViewportSize({ width, height: 1400 });
    await page.waitForTimeout(600);
    const list = (await rows.evaluateAll((items) => items.map((item) => { const b = item.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, bottom: b.bottom }; }))).slice(0, kind === 'pc' ? 9 : 8);   // 내려도 보이지 않는 줄은 빼서 그림을 줄인다
    const top = await page.getByText('오늘', { exact: true }).filter({ visible: true }).first().evaluate((node, firstRow) => {
      let box = node; while (box.parentElement && box.parentElement.getBoundingClientRect().bottom <= firstRow + 1) box = box.parentElement;
      return box.getBoundingClientRect().top;
    }, list[0].y);
    const clip = { x: list[0].x, y: top, width: list[0].width, height: list.at(-1).bottom - top };
    await page.screenshot({ path: join(raw, `${kind}-rows-${scheme}.png`), clip });
    spot('rows', at(clip));
    spot('cuts', list.map((item) => +((item.bottom - top) / clip.height * 100).toFixed(3)));
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(600);
  }
  const hero = rows.filter({ hasText: HERO.row.title });
  const box = await hero.boundingBox();
  spot('hero', at(box));
  await hero.click();
  await page.getByText('개발할 인턴을 모집합니다').waitFor();
  await save('detail');
  if (!kind.startsWith('install')) {
    const textBox = (node) => { const range = document.createRange(); range.selectNodeContents(node); const b = range.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; };
    spot('reason', at(await page.locator('.detail-reason:visible').first().evaluate(textBox)));
    spot('summary', (await page.locator('.summary:visible > :not(h3)').evaluateAll((nodes) => nodes.flatMap((node) => node.children.length ? [...node.children] : [node]).map((node) => {
      const range = document.createRange(); range.selectNodeContents(node); const b = range.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height };
    }))).map(at));
    if (kind === 'pc') spot('pane', at(await page.locator('.detail-pane:visible').first().boundingBox()));
  }
  // 저장한 뒤의 책갈피 단추만 따로 찍어 상세 그림 위에 겹친다.
  if (!kind.startsWith('install')) {
    const button = page.locator('.save-button:visible').first();
    await button.click();
    await page.locator('.save-button[aria-pressed="true"]:visible').first().waitFor();
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.waitForTimeout(600);
    await checkNotice('save');
    const place = await button.boundingBox();
    spot('save', at(place));
    await page.screenshot({ path: join(raw, `${kind}-save-${scheme}.png`), clip: place });
    // 휴대폰은 마감 줄만, 목록도 함께 보이는 PC는 화면 전체를 그날 것으로 찍는다.
    state.later = true;
    await page.clock.setFixedTime(new Date(LATER));
    await page.reload();
    await page.getByText('개발할 인턴을 모집합니다').or(rows.filter({ hasText: HERO.row.title })).first().waitFor();
    if (!await page.getByText('개발할 인턴을 모집합니다').isVisible()) await rows.filter({ hasText: HERO.row.title }).click();
    const line = page.locator('.detail-deadline:visible').first();
    await line.filter({ hasText: 'D-3' }).waitFor();
    await page.waitForTimeout(600);
    if (kind === 'pc') {
      if (!await page.locator('.save-button[aria-pressed="true"]:visible').count()) await page.locator('.save-button:visible').first().click();
      await page.locator('.save-button[aria-pressed="true"]:visible').first().waitFor();
      // 저장은 11일 전의 일이다. 방금 누른 안내는 사라진 뒤에 찍는다.
      await page.locator('.toast').filter({ hasText: '저장했습니다', visible: true }).waitFor({ state: 'hidden' });
      await foldKeywords();
      await save('later');
    } else {
      const d = await line.boundingBox();
      spot('dday', at(d));
      await page.screenshot({ path: join(raw, `${kind}-dday-${scheme}.png`), clip: d });
    }
  }
  await context.close();
}

const vite = spawn(join(root, 'node_modules/.bin/vite'), ['--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: root, stdio: 'ignore', env: { ...process.env, VITE_SUPABASE_URL: 'https://mock-admin.supabase.co', VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_mock' },
});
const spots = { phone: {}, pc: {} };
const raw = mkdtempSync(join(tmpdir(), 'showcase-'));
let browser;
try {
  for (let i = 0; ; i++) {
    try { await fetch(base); break; } catch { if (i > 100) throw new Error('dev 서버가 뜨지 않아요'); await new Promise((r) => setTimeout(r, 200)); }
  }
  browser = await chromium.launch();
  await Promise.all(['light', 'dark'].map(async (scheme) => {
    // 틀의 앱 자리와 같은 비율로 찍는다. 휴대폰은 줄여 보여도 글자가 읽히게 가장 좁은 폭에서 찍는다.
    await shoot(browser, { kind: 'phone', width: 360, height: 716, scheme, raw });
    await shoot(browser, { kind: 'pc', width: 1180, height: 622, scheme, raw });
  }));
  for (const file of ['phone-dday-light', 'phone-dday-dark', 'phone-save-light', 'phone-save-dark', 'pc-save-light', 'pc-save-dark']) {
    execFileSync(python, ['-c', 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").save(sys.argv[2], "WEBP", quality=90, method=6)', join(raw, `${file}.png`), join(out, `${file}.webp`)]);
    console.log(`${file}.webp ${(statSync(join(out, `${file}.webp`)).size / 1024).toFixed(1)}KB`);
  }
  // PWA 설치 창의 미리보기(vite.config.ts manifest의 sizes와 같은 픽셀: 794x1782, 1425x900).
  await shoot(browser, { kind: 'install-phone', width: 397, height: 891, scheme: 'light', raw });
  await shoot(browser, { kind: 'install-pc', width: 1425, height: 900, scale: 1, scheme: 'light', raw });
  if (process.env.RAW) { mkdirSync(process.env.RAW, { recursive: true }); execFileSync('cp', ['-r', `${raw}/.`, process.env.RAW]); }
  mkdirSync(out, { recursive: true });
  // 화면에 그려지는 가장 큰 폭(휴대폰 약 240px, PC 약 780px)의 2배 남짓만 남긴다.
  for (const scheme of ['light', 'dark']) for (const [kind, width, quality] of [['phone', 603, 86], ['pc', 1600, 82]]) for (const name of kind === 'pc' ? ['list', 'detail', 'later', 'rows'] : ['list', 'detail', 'rows']) {
    const file = `${kind}-${name}-${scheme}`;
    execFileSync(python, ['-c', 'import sys; from PIL import Image; im = Image.open(sys.argv[1]).convert("RGB"); w = int(sys.argv[3]); im.resize((w, round(im.height * w / im.width)), Image.LANCZOS).save(sys.argv[2], "WEBP", quality=int(sys.argv[4]), method=6)',
      join(raw, `${file}.png`), join(out, `${file}.webp`), String(name === 'rows' ? Math.round(width * spots[kind].rows[2] / 100) : width), String(quality)]);
    console.log(`${file}.webp ${(statSync(join(out, `${file}.webp`)).size / 1024).toFixed(1)}KB`);
  }
  writeFileSync(join(root, 'src/showcase-spots.ts'), `// scripts/capture-showcase.mjs가 쓴다. 손으로 고치지 않는다. 앱 화면 크기에 대한 %: [왼쪽, 위, 너비, 높이]. cuts는 목록 그림 안에서 줄이 끝나는 자리(%).\nexport const SPOTS = ${JSON.stringify(spots, null, 2).replace(/\[\s+([^[\]]+?)\s+\]/g, (_, list) => `[${list.replace(/\s+/g, ' ')}]`)} as const;\n`);
  for (const [from, name] of [['install-phone-list-light', 'phone'], ['install-pc-detail-light', 'desktop']]) {
    const file = join(root, `public/screenshots/${name}.png`);
    execFileSync(python, ['-c', 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").quantize(256, dither=Image.Dither.NONE).save(sys.argv[2], optimize=True)', join(raw, `${from}.png`), file]);
    console.log(`screenshots/${name}.png ${(statSync(file).size / 1024).toFixed(1)}KB`);
  }
} finally {
  await browser?.close();
  vite.kill();
  rmSync(raw, { recursive: true, force: true });
}
