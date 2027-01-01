import { test, expect, type Page } from '@playwright/test';

// 관리자 계정에게만 설정 홈에 "관리자" 줄이 보이고, 눌러 열리는 하위 쪽이 관리자 화면을 그대로 보여 주는지 본다.
// 서버는 가짜 Supabase 주소(mock-admin)로 뜨며 모든 요청은 여기서 가로챈다(playwright.config.ts의 admin-* 프로젝트).
const KEY = 'sb-mock-admin-auth-token';
const SHOTS = process.env.ADMC_SHOTS ?? 'test-results/admc';
const session = (id: string) => ({
  access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: Math.floor(Date.now() / 1000) + 36000,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com`, app_metadata: {}, user_metadata: { name: id }, created_at: '2027-02-01T00:00:00Z' },   // 약관 안내(policy-notice.spec)가 뜨지 않는 새 계정
});
const NOW = Math.floor(Date.now() / 1000);

interface MockOptions { pendingClubs?: boolean; newClubs?: boolean; clubReports?: boolean; clubReq?: boolean; clubCalls?: unknown[][]; queue?: Queue; isAdmin?: (call: number) => boolean; deny?: boolean; crowded?: boolean; more?: 'data' | 'missing'; traffic?: 'data' | 'missing' | 'fail'; todo?: boolean; feedback?: 'rows' | 'fail'; errors?: 'rows' | 'fail' | 'failOnce' | 'missing' | 'slow'; errorCalls?: { n: number }; mine?: boolean; statusFail?: boolean | number; statusDelay?: number; moreFail?: boolean | number; track?: { active: number; peak: number; order: string[] }; users?: { calls: Array<{ filter: string | null; query: string; offset: number; at: number }>; legacy?: boolean }; pager?: Pages }
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
/** 확인할 모집 글 더미. fail: 다음 처리 요청 하나를 끊거나('offline') 그사이 바뀐 것으로('changed') 답한다. */
interface Queue { rows: PendingRow[]; calls: [string, Record<string, unknown>][]; fail?: 'offline' | 'changed'; delay?: number }
/** 쪽 넘김 더미: 사용자 total명. failOffset 쪽은 500, delay는 사용자 목록만 늦춘다. */
interface Pages { total: number; offsets: number[]; failOffset?: number; delay?: number }
interface PendingRow { ref: string; notice_id: string | null; version: number; club_name: string; category: string; official: boolean; flagged: boolean; updated_at: string; next: Record<string, unknown>; prev: Record<string, unknown> | null; photos?: number; hidden?: boolean }
const post = (n: number, title: string, more: Partial<PendingRow> = {}, next: Record<string, unknown> = {}): PendingRow => ({
  ref: `review/${n}`, notice_id: null, version: 1, club_name: `가상 동아리 ${n}`, category: '중앙동아리', official: false, flagged: false, updated_at: ago(n * 60_000), prev: null, ...more,
  next: { title, body: '함께할 부원을 찾습니다.', deadline: null, always_open: true, apply_url: null, instagram_url: null, ...next },
});
const PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#4a8c6f"/><circle cx="300" cy="300" r="160" fill="#f2d27a"/></svg>';
const LONG_BODY = Array.from({ length: 8 }, (_, i) => `${i + 1}. 매주 수요일 저녁에 모여 로봇을 만듭니다. 처음이어도 선배가 옆에서 알려 줍니다. 문의는 가상 연락처 010-0000-0000으로 해 주세요.`).join('\n');
const LONG_NAME = '아주긴이름을가진가상의융합창업로봇인공지능연구학술동아리와친구들';
function dummyQueue(): PendingRow[] {
  const before = { title: '독서 부원 모집', body: '책을 읽습니다.', deadline: '2027-03-02T14:59:00Z', always_open: false, apply_url: null, instagram_url: null };
  return [
    post(1, '로봇 동아리 부원 모집', { photos: 3 }, { body: LONG_BODY, apply_url: 'https://forms.gle/example', instagram_url: 'https://www.instagram.com/p/Cexample/' }),
    post(2, '산책 모임'),
    post(3, '독서 부원 추가 모집', { notice_id: 'club-campus/3', version: 4, category: '학회', prev: before, photos: 1 }, { title: '독서 부원 추가 모집', body: '책을 읽고 이야기합니다.\n신입도 좋습니다.', deadline: '2027-03-09T14:59:00Z', always_open: false }),
    post(4, '말씀 읽기 모임', { flagged: true, category: '연합 동아리' }),
    post(5, '밴드 새 공연 팀', { official: true }),
    post(6, `${LONG_NAME} 2027년 1학기 신입 부원 및 운영진 통합 모집 안내`, { club_name: LONG_NAME }),
    ...Array.from({ length: 6 }, (_, i) => post(7 + i, `가상 모집 글 ${i + 1}`)),
  ];
}
const MORE = () => ({
  workers: {
    push: { interval_seconds: 1800, duration_ms: 312, candidate_ms: 140, overdue: false, last_success_at: ago(3 * 3600_000), last_failure: { at: ago(600_000), stage: 'candidate_lookup', kind: 'StoreError', sqlstate: '57014', candidate_ms: 8001 } },
    ocr: { interval_seconds: 600, duration_ms: 900, overdue: true, last_success_at: ago(2 * 3600_000), last_failure: null },
  },
  push: { failed_24h: 3, expired_404_24h: 1, expired_410_24h: 2, expired_404_7d: 4, expired_410_7d: 7 },
  boards: [{ source_id: 'cscience-notice', failures_24h: 2, last_failure_at: ago(1800_000), last_failure_kind: 'FetchError' }],
  database: { bytes: 425_000_000, limit_bytes: 500_000_000, measured_at: ago(600_000) },
  purge: { ok: true, deleted: 5, counts: { notices: 5 }, at: ago(900_000) },
  ai: { day_utc: '2026-12-06', providers: { gemini: { calls_today: 60, http_429_today: 1, local_cap_blocks_today: 2, keys_at_judge_cap_today: 1 }, groq: { calls_today: 5, http_429_today: 0, local_cap_blocks_today: 0, keys_at_judge_cap_today: 0 } } },
});
async function mock(page: Page, admin: boolean, delay = 0, options: MockOptions = {}) {
  let adminCalls = 0;
  let statusCalls = 0;
  let moreCalls = 0;
  let errorCalls = 0;
  const resolved = new Map<string, string>();
  const clubReported = [
    { notice_id: 'club-campus/1', title: '조용한 글', club_name: '코딩 동아리', official: false, origin: 'share', report_count: 1, needs_review: false, hidden: false },
    { notice_id: 'club-campus/2', title: '의심스러운 글', club_name: null, official: true, origin: 'operator', report_count: 4, needs_review: true, hidden: false },
    { notice_id: 'club-campus/3', title: '세 번째 글', club_name: '독서 학회', official: false, origin: 'share', report_count: 2, needs_review: false, hidden: false },
    { notice_id: 'club-flagged/4', title: '숨긴 글', club_name: null, official: false, origin: 'share', report_count: 3, needs_review: false, hidden: true, restorable: true },
  ];
  const clubPending = [
    { id: 11, club_id: 1, club_name: '코딩 동아리', new_club_name: null, user_id: 'u1', email: 'chair@example.com', message: '이번 학기 회장입니다', status: 'pending' },
    { id: 12, club_id: null, club_name: null, new_club_name: '새 동아리', user_id: 'u2', email: 'new@example.com', message: '새로 만들었습니다', status: 'pending' },
  ];
  const FEEDBACK = [
    { id: 'f1', kind: 'bug', body: '알림이 두 번 옵니다', reply_email: null, created_at: ago(3600_000), user_email: 'a@example.com' },
    { id: 'f2', kind: 'idea', body: '다크 모드에서 글자가 흐립니다', reply_email: 'b@example.com', created_at: ago(7200_000), user_email: 'b@example.com' },
  ];
  await page.route('https://mock-admin.supabase.co/**', async (route) => {
    const url = new URL(route.request().url());
    // track: 관리자 조회가 동시에 몇 개까지 떠 있었는지(지연 동안을 진행 중으로 센다)와 시작 순서를 기록한다.
    const adminRpc = url.pathname.match(/\/rpc\/(admin_[a-z_]+)$/)?.[1];
    if (adminRpc && options.track) { options.track.active += 1; options.track.peak = Math.max(options.track.peak, options.track.active); options.track.order.push(adminRpc); }
    if (delay && adminRpc) await new Promise((resolve) => setTimeout(resolve, delay));
    if (adminRpc && options.track) options.track.active -= 1;
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // 연결 키 확인 함수는 다른 주소라 CORS 사전 요청부터 답해야 설정이 5초 상한까지 기다리지 않는다.
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (url.pathname.startsWith('/functions/v1/')) return route.fulfill({ status: route.request().method() === 'OPTIONS' ? 204 : 200, headers: cors, contentType: 'application/json', body: route.request().method() === 'OPTIONS' ? '' : '{}' });
    if (url.pathname.startsWith('/auth/v1/logout')) return route.fulfill({ status: 204, body: '' });
    if (url.pathname.startsWith('/auth/v1/')) return json({});
    // 첫 설정 창이 설정 화면을 가리지 않도록 프로필 표는 아직 없는 것으로 답한다(앱은 이때 첫 설정을 띄우지 않는다).
    if (url.pathname.endsWith('/rest/v1/user_profiles')) return json({ code: 'PGRST205', message: 'missing' }, 404);
    const rpc = url.pathname.match(/\/rest\/v1\/rpc\/(.+)$/)?.[1];
    if (rpc === 'is_admin') return json(options.isAdmin ? options.isAdmin(++adminCalls) : admin);
    if (options.deny && rpc?.startsWith('admin_')) return json({ code: '42501', message: 'forbidden' }, 403);
    if (rpc === 'admin_ops_status' && options.statusDelay) await new Promise((resolve) => setTimeout(resolve, options.statusDelay));
    if (rpc === 'admin_ops_status' && options.statusFail && (options.statusFail === true || ++statusCalls <= options.statusFail)) return json({ code: 'XX000', message: 'boom' }, 500);
    if (rpc === 'admin_ops_more' && options.moreFail && (options.moreFail === true || ++moreCalls <= options.moreFail)) return json({ code: 'XX000', message: 'boom' }, 500);
    if (rpc === 'admin_traffic' && options.traffic === 'missing') return json({ code: 'PGRST202', message: 'function not found' }, 404);
    if (rpc === 'admin_traffic' && options.traffic === 'fail') return json({ code: 'XX000', message: 'boom' }, 500);
    if (rpc === 'admin_traffic' && options.traffic === 'data') {
      const hour = (h: number) => Math.floor((NOW - h * 3600) / 3600) * 3600;
      return json({
        web_hourly: { fetched_at: new Date().toISOString(), data: { rows: Array.from({ length: 24 * 14 }, (_, i) => [hour(24 * 14 - i), 2, 3]) } },
        search_daily: { fetched_at: new Date().toISOString(), data: { rows: Array.from({ length: 8 }, (_, i) => [new Date(Date.now() - (9 - i) * 86400000).toISOString().slice(0, 10), 1, 10]), first_incomplete_date: null } },
        search_queries: { fetched_at: new Date().toISOString(), data: { rows: [['성균관대 공지', 3, 40], ['성대 인턴', 1, 12]] } },
      });
    }
    if (rpc === 'admin_ops_more' && options.more === 'data') return json(MORE());
    if (rpc === 'admin_list_client_errors' && options.errors) {
      if (options.errorCalls) options.errorCalls.n += 1;
      if (options.errors === 'slow') await new Promise((resolve) => setTimeout(resolve, 600));
      if (options.errors === 'fail' || (options.errors === 'failOnce' && ++errorCalls === 1)) return json({ code: 'XX000', message: 'boom' }, 500);
      if (options.errors === 'missing') return json({ code: 'PGRST202', message: 'function not found' }, 404);
      return json([
        { kind: 'error', message: "TypeError: Cannot read properties of undefined (reading 'x')", stack: "TypeError: boom\n    at render (app.js:1:1)\n    at run (app.js:2:2)", route: 'settings:notifications', version: 'abc1234', ua_family: 'Samsung 모바일', count: 12, first_seen: ago(5 * 3600_000), last_seen: ago(600_000) },
        { kind: 'handled', message: 'refreshPush: Error: timeout ' + '아주 긴 메시지가 한 줄을 넘어가도 잘려서 한 줄만 보여야 합니다 '.repeat(4), stack: null, route: 'home', version: 'abc1234', ua_family: 'Chrome', count: 3, first_seen: ago(2 * 86400_000), last_seen: ago(3600_000) },
      ]);
    }
    if (rpc === 'admin_ops_more' && options.more === 'missing') return json({ code: 'PGRST202', message: 'function not found' }, 404);
    if (rpc === 'admin_list_feedback' && options.feedback) return json(FEEDBACK.map((row) => ({ ...row, resolved_at: resolved.get(row.id) ?? null })));
    if (rpc === 'admin_set_feedback_resolved') {
      if (options.feedback === 'fail') return json({ code: 'XX000', message: 'boom' }, 500);
      const body = route.request().postDataJSON() as { p_id: string; p_resolved: boolean };
      const at = new Date().toISOString();
      if (body.p_resolved) resolved.set(body.p_id, at); else resolved.delete(body.p_id);
      return json(body.p_resolved ? at : null);
    }
    if (rpc === 'my_feedback' && options.mine) return json([
      { id: 'm1', kind: 'question', body: '푸시가 안 옵니다. ' + '아주 긴 문의 내용이 두 줄을 넘어가면 말줄임표로 잘려야 합니다. '.repeat(8), created_at: '2026-12-05T01:00:00Z', resolved_at: '2026-12-06T01:00:00Z' },
      { id: 'm2', kind: 'idea', body: '저장 목록 정렬을 바꿔 주세요', created_at: '2026-12-04T01:00:00Z', resolved_at: null },
    ]);
    if (rpc === 'admin_overview') return json({ ...(options.feedback ? { feedback_open: FEEDBACK.length - resolved.size } : {}), users_total: 42, users_new_7d: 3, active_1d: 5, active_7d: 12, active_30d: 20, onboarded: 30, push_users: 9, push_devices: 11, ai_key_users: 4, reported_posts: options.crowded || options.todo ? 2 : 0, board_requests_open: options.crowded ? 1 : 0, feedback_7d: options.crowded ? 3 : 0 });
    if (rpc === 'admin_ops_status' && options.crowded) return json({ server: null, ocr: { pending: 30, failed: 0, failed_permanent: 3, failed_retry: 1, image_only_7d: 5, ready: 1, tried_1h: 0 }, ai: { judged_1h: 0, judged_24h: 0, graduation_pending: 30, key_errors_24h: 2, keys_active: 1, limited_24h: 1 }, push: { sent_24h: 0, not_sent_24h: 4 }, notices: { new_24h: 0, total: 0 }, stale_sources: [{ id: 'a', name: '게시판 A', last_success_at: null }, { id: 'b', name: '게시판 B', last_success_at: null }] });
    if (rpc === 'admin_ops_status') return json({ server: { collected_at: new Date().toISOString(), snapshot: { memory_kb: { total: 1000000, available: 400000, swap_total: 1000000, swap_free: 900000 }, load: [0.3, 0.2, 0.1], disk_bytes: { total: 40e9, free: 20e9 }, uptime_seconds: 864000, units: Object.fromEntries(['crawl', 'ocr', 'judge', 'push', 'canvas', 'gcal', 'indexnow'].map((k) => [k, { active: 'inactive', sub: 'dead', result: 'success', timer_active: 'active' }]).concat([['api', { active: 'active', sub: 'running' }]])) } }, ocr: { pending: 0, failed: 0, failed_permanent: 3, failed_retry: 0, image_only_7d: 5, ready: 1, tried_1h: 0 }, ai: { judged_1h: 0, judged_24h: 0, graduation_pending: 0, key_errors_24h: 0, keys_active: 1, limited_24h: 1 }, push: { sent_24h: 0, not_sent_24h: 0 }, notices: { new_24h: 0, total: 0 }, stale_sources: [] });
    if (rpc === 'admin_ops_timeseries') return json({ hours: 6, server: Array.from({ length: 30 }, (_, i) => [NOW - (30 - i) * 60, 40 + (i % 7), 5, 0.3 + (i % 5) / 10]), hourly: Array.from({ length: 24 }, (_, i) => [NOW - (24 - i) * 3600, i % 5, i % 3, i % 4, i % 6]) });
    if (rpc === 'admin_server_recent') return json([]);
    if (rpc === 'admin_list_users' && options.pager) {
      const pager = options.pager;
      const { p_offset: offset = 0, p_limit: limit = 50, p_filter: filter } = route.request().postDataJSON() as { p_offset?: number; p_limit?: number; p_filter?: string };
      pager.offsets.push(offset);
      if (pager.delay) await new Promise((resolve) => setTimeout(resolve, pager.delay));
      if (offset === pager.failOffset) return json({ code: 'XX000', message: 'boom' }, 500);
      const total = filter ? Math.ceil(pager.total / 2) : pager.total;
      return json(Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({ user_id: `p${offset + i}`, email: `user${offset + i}@example.com`, name: `사람${offset + i + 1}`, created_at: '2026-01-01T00:00:00Z', last_sign_in_at: null, last_active_at: null, onboarded: true, department: '소프트웨어학과', subscriptions: 1, devices: 1, saved: 0, ai_providers: [], ai_key_error: false, total })));
    }
    if (rpc === 'admin_list_users' && options.users) {
      const body = route.request().postDataJSON() as { p_filter?: string | null; p_query?: string; p_offset?: number };
      options.users.calls.push({ filter: body.p_filter ?? null, query: body.p_query ?? '', offset: body.p_offset ?? 0, at: Date.now() });
      const none = { hidden_posts: 0, reports_received: 0, blocked_by_users: 0 };
      const base = { created_at: '2026-01-01T00:00:00Z', last_sign_in_at: null, last_active_at: ago(3600_000), onboarded: true, department: '소프트웨어학과', subscriptions: 2, devices: 1, saved: 3, ai_providers: [] as string[], ai_key_error: false, double_majors: [] as string[] };
      const all = [
        { ...base, user_id: 'u1', email: 'a@example.com', name: '김성대', ai_providers: ['gemini'], ai_key_error: true, dormant: false, sanction: none, double_majors: ['컴퓨터공학과', '경영학과'] },
        { ...base, user_id: 'u2', email: 'dormant@example.com', name: '이휴면', devices: 0, last_active_at: ago(30 * 86400_000), dormant: true, sanction: none },
        { ...base, user_id: 'u3', email: 'sanction@example.com', name: '박제재', dormant: false, sanction: { hidden_posts: 2, reports_received: 3, blocked_by_users: 1 } },
        { ...base, user_id: 'u5', email: 'idle@example.com', name: '정오래', last_active_at: ago(23 * 86400_000), dormant: false, sanction: none },
        { ...base, user_id: 'u4', email: 'both@example.com', name: '최둘다', devices: 0, last_active_at: null, dormant: true, sanction: { hidden_posts: 0, reports_received: 1, blocked_by_users: 0 } },
      ];
      const q = (body.p_query ?? '').toLowerCase();
      const rows = all.filter((u) => (!q || u.email.includes(q) || u.name.includes(q))
        && (body.p_filter === 'dormant' ? u.dormant : body.p_filter === 'sanctioned' ? u.sanction.hidden_posts + u.sanction.reports_received + u.sanction.blocked_by_users > 0 : true));
      return json(rows.map((u) => options.users?.legacy ? Object.fromEntries(Object.entries(u).filter(([k]) => k !== 'dormant' && k !== 'sanction')) : u).map((u) => ({ ...u, total: rows.length })));
    }
    if (rpc === 'admin_list_users') return json([{ user_id: 'u1', email: 'a@example.com', name: '김성대', created_at: '2026-01-01T00:00:00Z', last_sign_in_at: null, last_active_at: null, onboarded: true, department: '소프트웨어학과', subscriptions: 2, devices: 1, saved: 3, ai_providers: ['gemini', 'groq'], ai_key_error: true, total: 1 }]);
    if (rpc === 'admin_list_operator_requests' && options.clubReq) return json(clubPending.map((row) => ({ ...row, created_at: ago(3600_000) })));
    if (rpc === 'admin_list_new_club_posts') return json(options.newClubs ? [
      { notice_id: 'club-campus/8', title: '로봇 부원 모집', club_name: '로봇동아리', category: '중앙동아리', body: '같이 만듭니다', flagged: false, hidden: false, official: false, created_at: ago(600_000) },
      { notice_id: 'club-flagged/9', title: '성경읽기 모임', club_name: '성경읽기', category: '연합 동아리', body: '성경 공부', flagged: true, hidden: true, restorable: true, official: false, created_at: ago(1200_000) },
    ] : []);
    if (options.queue) {
      const queue = options.queue;
      if (rpc === 'admin_list_club_pending') return json(queue.rows);
      if (rpc === 'admin_approve_club_post' || rpc === 'admin_reject_club_post') {
        const body = route.request().postDataJSON() as { p_ref: string };
        queue.calls.push([rpc === 'admin_approve_club_post' ? 'approve' : 'reject', body]);
        if (queue.delay) await new Promise((resolve) => setTimeout(resolve, queue.delay));
        const fail = queue.fail; queue.fail = undefined;
        if (fail === 'offline') return route.abort('internetdisconnected');
        if (fail === 'changed') {
          queue.rows = queue.rows.map((row) => row.ref === body.p_ref ? { ...row, version: row.version + 1, next: { ...row.next, body: '올린 사람이 방금 고친 글입니다.' } } : row);
          return json({ code: 'P0001', message: 'club_changed' }, 400);
        }
        queue.rows = queue.rows.filter((row) => row.ref !== body.p_ref);
        return json(rpc === 'admin_approve_club_post' ? 'club-campus/11' : null);
      }
      if (rpc === 'admin_club_media') {
        const { p_notice_id: ref } = route.request().postDataJSON() as { p_notice_id: string };
        const count = queue.rows.find((row) => row.ref === ref)?.photos ?? 0;
        return json(Array.from({ length: count }, (_, i) => ({ storage_path: `${ref}-${i + 1}.svg`, changed: false })));
      }
      if (url.pathname.startsWith('/storage/v1/object/sign/club-media/')) {
        if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO });
        return json({ signedURL: url.pathname.replace('/storage/v1', '') + '?token=t' });
      }
    }
    if (rpc === 'admin_list_club_pending' && options.pendingClubs) {
      const done = new Set((options.clubCalls ?? []).filter(([name]) => name === 'approve' || name === 'reject').map(([, b]) => (b as { p_ref: string }).p_ref));
      const next = { title: '로봇 부원 모집', body: '같이 만듭니다', deadline: null, always_open: true, apply_url: null, instagram_url: null };
      return json([
        { ref: 'review/11', notice_id: null, version: 1, club_name: '로봇동아리', category: '중앙동아리', official: false, flagged: false, updated_at: ago(600_000), next, prev: null },
        { ref: 'review/12', notice_id: 'club-campus/3', version: 4, club_name: '독서모임', category: '학회', official: false, flagged: false, updated_at: ago(900_000), next: { ...next, title: '독서 부원 모집', body: '바뀐 글' }, prev: { ...next, title: '독서 부원 모집', body: '앞 글' } },
      ].filter((row) => !done.has(row.ref)));
    }
    if (rpc === 'admin_approve_club_post' || rpc === 'admin_reject_club_post') {
      options.clubCalls?.push([rpc.includes('approve') ? 'approve' : 'reject', route.request().postDataJSON()]);
      return json(rpc.includes('approve') ? 'club-campus/11' : null);
    }
    if (rpc === 'admin_list_reported_club_posts' && options.clubReports) return json(clubReported.map((row) => ({ ...row, last_reported_at: ago(1800_000) })));
    if (rpc === 'admin_club_media') {
      const body = route.request().postDataJSON() as { p_notice_id: string };
      options.clubCalls?.push(['media', body]);
      if (body.p_notice_id === 'club-campus/3' && (options.clubCalls ?? []).filter(([name, b]) => name === 'media' && (b as { p_notice_id: string }).p_notice_id === body.p_notice_id).length === 1)
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' });
      return json(body.p_notice_id === 'club-campus/2' ? [{ storage_path: `p-${'a'.repeat(32)}.jpg`, changed: true }] : []);
    }
    if (url.pathname.startsWith('/storage/v1/object/sign/club-media/')) return json({ signedURL: `/object/sign/club-media/x.jpg?token=t` });
    if (rpc === 'admin_restore_club_post') {
      const body = route.request().postDataJSON() as { p_notice_id: string };
      options.clubCalls?.push(['restore', body]);
      const at = clubReported.findIndex((row) => row.notice_id === body.p_notice_id);
      if (at >= 0) clubReported.splice(at, 1);
      return json(null);
    }
    if (rpc === 'admin_resolve_club_report') {
      const body = route.request().postDataJSON() as { p_notice_id: string; p_action: string };
      options.clubCalls?.push(['resolve', body]);
      const at = clubReported.findIndex((row) => row.notice_id === body.p_notice_id);
      if (at >= 0) clubReported.splice(at, 1);
      return json(null);
    }
    if (rpc === 'admin_decide_operator_request') {
      const body = route.request().postDataJSON() as { p_id: number };
      options.clubCalls?.push(['decide', body]);
      const at = clubPending.findIndex((row) => row.id === body.p_id);
      if (at >= 0) clubPending.splice(at, 1);
      return json(null);
    }
    if (rpc === 'club_submit_recruitment') { options.clubCalls?.push(['submit', route.request().postDataJSON()]); return json('club-campus/9500'); }
    if (url.pathname.endsWith('/rest/v1/clubs')) return json([{ id: 1, name: '코딩 동아리', kind: 'central' }, { id: 2, name: '독서 학회', kind: 'academic' }]);
    if (rpc?.startsWith('admin_list_')) return json([]);
    return json(url.pathname.includes('/rpc/') ? null : []);
  });
}
async function open(page: Page, user: string, admin: boolean, path = '/?api=sample/api/v1&view=settings', delay = 0, options: MockOptions = {}) {
  await mock(page, admin, delay, options);
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session(user))]);
  await page.goto(path);
  await settled(page);
}
// 계정 정보를 다 받기 전까지(최대 5초) 설정은 숨겨 두므로 첫 확인만 넉넉히 기다린다.
async function settled(page: Page) { await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible({ timeout: 15000 }); }
// 그래프는 접혀 있어서 보려면 한 번 펼친다.
const openCharts = async (_page: Page) => { /* 그래프는 처음부터 보인다 */ };
/* 정상 구역(워커·알림·늦은 게시판·실패 게시판)은 접힌 한 줄 카드 안에 있다. 있으면 펼친다. */
const unfold = async (page: Page) => { const fold = page.getByRole('button', { name: /이상 없음 · / }); await expect(fold).toBeVisible(); if ((await fold.getAttribute('aria-expanded')) === 'false') await fold.click(); };
const row = (page: Page) => page.getByRole('link', { name: /^관리자/ });
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test('normal account: no admin row, and the admin address falls back to settings home', async ({ page }) => {
  await open(page, 'user-a', false);
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible();
  await expect(row(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '운영', exact: true })).toHaveCount(0);
  await page.addInitScript(() => {
    const w = window as unknown as { adminVisible: boolean };
    w.adminVisible = false;
    new MutationObserver(() => {
      if (document.title.includes('관리자') || document.querySelector('h1')?.textContent === '관리자'
        || document.querySelector('[aria-label="관리 메뉴"], #admin-sec-server')) w.adminVisible = true;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const calls: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.includes('/rpc/admin_')) calls.push('admin'); });
  for (const tab of ['', '&tab=users']) {
    await page.goto('/?api=sample/api/v1&view=settings&section=admin' + tab);
    await settled(page);
    await expect(page.getByRole('heading', { name: '설정', level: 1, exact: true })).toBeVisible();
    await expect(row(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/section=admin|tab=users/);
    expect(await page.evaluate(() => (window as unknown as { adminVisible: boolean }).adminVisible)).toBe(false);
  }
  expect(calls).toEqual([]);
});

test('admin account: row opens the console in the settings frame, back returns in one step', async ({ page }) => {
  await open(page, 'admin-a', true);
  await expect(row(page)).toBeVisible();
  await row(page).click();
  await expect(page).toHaveURL(/view=settings&section=admin/);
  await expect(page.getByRole('heading', { name: '관리자', level: 1 })).toBeVisible();
  const users = page.getByRole('radio', { name: '사용자' });
  await expect(users).toBeVisible();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect(page.getByText('OCR 건너뜀')).toBeVisible();
  // PC에서는 본 사이트의 사이드바가 그대로 남아 있어야 한다(관리자 CSS가 본 사이트 반응형 규칙을 덮으면 사라진다).
  if (test.info().project.name === 'admin-desktop') await expect(page.getByRole('complementary', { name: '탐색' })).toBeVisible();
  await noOverflow(page);
  await users.click();
  await expect(page.getByText('김성대')).toBeVisible();
  await expect(page.getByText('Gemini', { exact: true })).toBeVisible();
  await expect(page.getByText('Groq', { exact: true })).toBeVisible();
  await expect(page.getByText('키 오류')).toBeVisible();
  await expect(page).toHaveURL(/tab=users/);
  await page.goBack();                                   // 탭은 주소만 바꿔 기록을 쌓지 않으므로 한 번에 설정 홈
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible();
  await expect(row(page)).toBeVisible();
});

test('logging out hides the row, and a non-admin account that signs in next never sees it', async ({ page }) => {
  await open(page, 'admin-a', true);
  await expect(row(page)).toBeVisible();
  await page.getByRole('button', { name: '이 기기에서 로그아웃' }).click();
  await expect(row(page)).toHaveCount(0);
  await page.unroute('https://mock-admin.supabase.co/**');
  await mock(page, false);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(session('user-b'))]);
  await page.goto('/?api=sample/api/v1&view=settings');
  await settled(page);
  await expect(row(page)).toHaveCount(0);
});

// 화면 이동 합계(layout-shift). 클릭 직후 0.5초 안의 이동도 빼지 않고 모두 센다.
async function trackShift(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number };
    w.__cls = 0;
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) w.__cls += (entry as unknown as { value: number }).value; }).observe({ type: 'layout-shift', buffered: true });
  });
}
const resetShift = (page: Page) => page.evaluate(() => { (window as unknown as { __cls: number }).__cls = 0; });
const readShift = (page: Page) => page.evaluate(() => (window as unknown as { __cls: number }).__cls);

test('admin console: entering and switching tabs does not move the screen (layout shift sum < 0.02)', async ({ page }) => {
  await trackShift(page);
  await open(page, 'admin-cls', true, '/?api=sample/api/v1&view=settings', 400);   // 응답이 늦게 와도 로딩 자리가 같은 크기여야 한다
  await resetShift(page);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect(page.getByText('OCR 건너뜀')).toBeVisible();
  await page.waitForTimeout(1200);
  const entry = await readShift(page);
  // 사용자가 직접 펼친 그래프는 그 아래 내용이 밀리는 것이 당연하므로 진입 측정에 넣지 않는다.
  await openCharts(page);
  await expect(page.getByRole('figure').first()).toBeVisible();
  await page.waitForTimeout(800);
  await resetShift(page);
  await page.getByRole('radio', { name: '사용자' }).click();
  await expect(page.getByText('김성대')).toBeVisible();
  await page.waitForTimeout(600);
  await page.getByRole('radio', { name: '신고' }).click();
  await expect(page.getByText('신고된 글이 없습니다')).toBeVisible();
  await page.getByRole('radio', { name: '요청·문의' }).click();
  await expect(page.getByText('받은 문의가 없습니다')).toBeVisible();
  await page.waitForTimeout(600);
  const tabs = await readShift(page);
  console.log(`[${test.info().project.name}] CLS entry=${entry.toFixed(4)} tabs=${tabs.toFixed(4)}`);
  expect(entry).toBeLessThan(0.02);
  expect(tabs).toBeLessThan(0.02);
});

test('admin console: tabs have icons, section titles are plain text like the settings, and no account chip is shown', async ({ page }) => {
  await open(page, 'admin-icons', true);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  for (const name of ['운영', '사용자', '신고', '요청·문의']) await expect(page.getByRole('radio', { name }).locator('svg')).toHaveCount(1);
  for (const name of ['사용자', '서버', '그래프', '처리 대기']) await expect(page.getByRole('region', { name, exact: true }).getByRole('heading').locator('svg')).toHaveCount(0);
  const analytics = page.getByRole('link', { name: /Cloudflare Web Analytics/ });
  await expect(analytics).toHaveAttribute('href', 'https://dash.cloudflare.com/?to=/:account/web-analytics');
  await expect(analytics).toHaveAttribute('target', '_blank');
  await expect(analytics).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.getByText('admin-icons@example.com')).toHaveCount(0);
  await expect(page.getByText('admin-icons', { exact: true })).toHaveCount(0);
  // 에브리타임 연결 구역은 없다(수집을 접었다).
  await expect(page.getByText(/에브리타임/)).toHaveCount(0);
});

test('admin entry waits for search terms and errors without moving visible sections', async ({ page }) => {
  await open(page, 'admin-stable', true, '/?api=sample/api/v1&view=settings', 0, { traffic: 'data', more: 'data' });
  for (const delayed of ['admin_traffic', 'admin_list_client_errors']) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const url = '**/rpc/' + delayed + '*';
    await page.route(url, async route => { await gate; await route.fallback(); }, { times: 1 });
    const requested = page.waitForRequest(url);
    if (delayed === 'admin_traffic') await row(page).click();
    else await page.reload();
    await requested;
    const server = page.locator('#admin-sec-server');
    const waiting = page.getByText('불러오는 중', { exact: true });
    try {
      await expect(server).not.toBeVisible({ timeout: 750 });
      await expect(waiting).toBeVisible();
      const pending = page.getByRole('dialog', { name: '불러오는 중' });
      await expect(pending).toBeVisible();
      await expect(page.getByRole('navigation', { name: '관리 메뉴' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '화면 전체 새로고침' })).toHaveCount(0);
      expect(await pending.boundingBox()).toEqual({ x: 0, y: 0, ...page.viewportSize() });
    } finally { release(); }
    await expect(server).toBeVisible();
    const top = (await server.boundingBox())!.y;
    await expect(page.getByText('많이 들어온 검색어 (28일)')).toBeVisible();
    await expect(waiting).toHaveCount(0);
    await page.waitForTimeout(600);
    expect((await server.boundingBox())!.y).toBe(top);
  }
});

test('admin users direct entry shows a full-screen loading state until the list arrives', async ({ page }) => {
  await open(page, 'admin-users-loading', true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const url = '**/rpc/admin_list_users*';
  await page.route(url, async route => { await gate; await route.fallback(); }, { times: 1 });
  const requested = page.waitForRequest(url);
  try {
    await page.goto('/?api=sample/api/v1&view=settings&section=admin&tab=users');
    await requested;
    await expect(page.getByRole('dialog', { name: '불러오는 중' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '관리 메뉴' })).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: '이메일이나 이름으로 찾기' })).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByText('김성대')).toBeVisible();
  await expect(page.getByRole('dialog', { name: '불러오는 중' })).toHaveCount(0);
});

test('admin loading can be left using browser back', async ({ page }) => {
  await open(page, 'admin-loading-back', true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const url = '**/rpc/admin_ops_status*';
  await page.route(url, async route => { await gate; await route.fallback(); }, { times: 1 });
  const requested = page.waitForRequest(url);
  try {
    await row(page).click();
    await requested;
    await expect(page.getByRole('dialog', { name: '불러오는 중' })).toBeVisible();
    await page.goBack();
    await expect(row(page)).toBeVisible();
    await expect(page.getByRole('dialog', { name: '불러오는 중' })).toHaveCount(0);
  } finally { release(); }
});

test('admin console: cached numbers wait for live checks, and another account never sees them', async ({ page }) => {
  await open(page, 'admin-cache-a', true);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await openCharts(page);
  await expect(page.getByRole('figure').first()).toBeVisible();
  await page.getByRole('radio', { name: '사용자' }).click();
  await expect(page.getByText('김성대')).toBeVisible();
  await page.getByRole('radio', { name: '운영' }).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await page.waitForTimeout(1200);
  // 기기에 남는 것은 숫자·상태 집계뿐이다. 이름·이메일은 저장하지 않는다.
  const stored = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('keyval-store'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const tx = db.transaction('keyval', 'readonly').objectStore('keyval');
    const keys = await new Promise<IDBValidKey[]>((resolve) => { const r = tx.getAllKeys(); r.onsuccess = () => resolve(r.result); });
    const all = await new Promise<unknown[]>((resolve) => { const r = tx.getAll(); r.onsuccess = () => resolve(r.result); });
    return { keys: keys.map(String), text: JSON.stringify(all) };
  });
  expect(stored.keys).toContain('admin-cache:v2:admin-cache-a');
  expect(stored.text).not.toContain('김성대');
  expect(stored.text).not.toContain('a@example.com');                       // 캐시는 0.5초 모아 기기에 쓴다
  await page.unroute('https://mock-admin.supabase.co/**');
  await mock(page, true, 500);
  // 캐시가 있어도 오류와 검색어를 받기 전에는 이전 배치를 잠깐 보여 주지 않는다.
  await page.reload();
  await expect(page.getByRole('dialog', { name: '불러오는 중' })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('불러오는 중', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: '운영' })).toHaveCount(0);
  await expect(page.getByText('전체 가입')).not.toBeVisible();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 10000 });
  await expect(page.getByText('OCR 건너뜀')).toBeVisible();
  await page.getByRole('radio', { name: '사용자' }).click();
  await expect(page.getByText('김성대')).toHaveCount(0);      // 목록은 기기에 없으니 새로 올 때까지 로딩 자리
  // 다른 관리자 계정으로 바꾸면 이전 계정의 값은 한 프레임도 보이지 않는다.
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(session('admin-cache-b'))]);
  await page.goto('/?api=sample/api/v1&view=settings&section=admin');
  await expect(page.getByRole('dialog', { name: '불러오는 중' })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('전체 가입')).not.toBeVisible();
  await expect(page.getByText('김성대')).toHaveCount(0);
});

test('admin cache key is removed on logout', async ({ page }) => {
  await open(page, 'admin-logout', true);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await page.waitForTimeout(1200);
  const keys = () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('keyval-store'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    return new Promise<string[]>((resolve) => { const r = db.transaction('keyval', 'readonly').objectStore('keyval').getAllKeys(); r.onsuccess = () => resolve(r.result.map(String)); });
  });
  expect(await keys()).toContain('admin-cache:v2:admin-logout');
  await page.goBack();
  await page.getByRole('button', { name: '이 기기에서 로그아웃' }).click();
  await expect(row(page)).toHaveCount(0);
  await expect.poll(keys).not.toContain('admin-cache:v2:admin-logout');
});

test('admin console: crowded data (reports, failed workers, no server record) does not move the screen either', async ({ page }) => {
  await trackShift(page);
  await open(page, 'admin-crowded', true, '/?api=sample/api/v1&view=settings', 400, { crowded: true });
  await resetShift(page);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect(page.getByRole('button', { name: /확인 필요 \d+건/ })).toBeVisible();
  // 낭독은 탭 이름이 먼저, 대기 건수가 뒤에 온다.
  await expect(page.getByRole('radio', { name: /신고/ })).toHaveAccessibleName('신고, 대기 2건');
  await expect(page.getByRole('radio', { name: /요청·문의/ })).toHaveAccessibleName('요청·문의, 대기 4건');
  await expect(page.getByRole('button', { name: /확인 필요 8개/ })).toBeVisible();
  await expect(page.getByText('게시판 A')).toBeVisible();
  await openCharts(page);
  await expect(page.getByRole('figure').first()).toBeVisible();
  await page.waitForTimeout(1200);
  const shift = await readShift(page);
  console.log(`[${test.info().project.name}] CLS crowded=${shift.toFixed(4)}`);
  expect(shift).toBeLessThan(0.02);
  await noOverflow(page);
});

const keysOf = (page: Page) => page.evaluate(async () => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('keyval-store'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  return new Promise<string[]>((resolve) => { const r = db.transaction('keyval', 'readonly').objectStore('keyval').getAllKeys(); r.onsuccess = () => resolve(r.result.map(String)); });
});
const watchSeen = (page: Page) => page.addInitScript(() => {
  (window as unknown as { __seen: boolean }).__seen = false;
  const look = () => { if (document.body?.innerText.includes('전체 가입')) (window as unknown as { __seen: boolean }).__seen = true; };
  new MutationObserver(look).observe(document, { childList: true, subtree: true, characterData: true });
});

test('admin console: when admin right was revoked, cached numbers are never drawn and the screen closes to settings home', async ({ page }) => {
  await open(page, 'admin-revoked', true);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect.poll(() => keysOf(page)).toContain('admin-cache:v2:admin-revoked');
  await page.unroute('https://mock-admin.supabase.co/**');
  await mock(page, true, 0, { isAdmin: (call) => call <= 1 });      // 앱이 처음 확인할 때만 관리자, 이후는 권한 없음
  await watchSeen(page);
  await page.goto('/?api=sample/api/v1&view=settings');
  await settled(page);
  await row(page).click();
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible();
  await expect(row(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/section=admin/);
  expect(await page.evaluate(() => (window as unknown as { __seen: boolean }).__seen)).toBe(false);
  await expect.poll(() => keysOf(page)).not.toContain('admin-cache:v2:admin-revoked');
});

test('admin console: a permission-denied answer from the server closes the screen and removes the cache', async ({ page }) => {
  await open(page, 'admin-denied', true);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await page.waitForTimeout(1200);
  await page.unroute('https://mock-admin.supabase.co/**');
  await mock(page, true, 0, { deny: true });
  await page.goto('/?api=sample/api/v1&view=settings');
  await settled(page);
  await row(page).click();
  await expect(page.getByRole('heading', { name: '내 설정' })).toBeVisible();
  await expect(row(page)).toHaveCount(0);
  await expect.poll(() => keysOf(page)).not.toContain('admin-cache:v2:admin-denied');
});

test('admin console: status strip says everything is fine, and the old "확인할 일" section is gone', async ({ page }) => {
  await open(page, 'admin-strip-ok', true);
  await row(page).click();
  await expect(page.getByText('모두 정상')).toBeVisible();
  await expect(page.getByRole('region', { name: '확인할 일' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '화면 전체 새로고침' })).toBeVisible();
  // 서버 구역 제목 줄에 기록 시각과 켜진 지, 정상이면 서버 → 처리 대기 → 저장 공간 → 워커 → 사용자 → 그래프(숫자 현황이 먼저, 한 줄 요약이 뒤)
  await expect(page.getByRole('region', { name: '서버', exact: true })).toContainText('방금 기록');
  await expect(page.getByRole('region', { name: '서버', exact: true })).toContainText('켜진 지 10일');
  const order = await page.locator('section[aria-label]').evaluateAll((list) => list.map((el) => el.getAttribute('aria-label')));
  expect(order.indexOf('서버')).toBeLessThan(order.indexOf('처리 대기'));
  // 정상 구역(워커·알림·늦은 게시판·실패 게시판)은 접힌 한 줄 카드 하나로 합쳐져 있고, 펼치면 구역들이 나온다.
  expect(order).not.toContain('워커');
  const fold = page.getByRole('button', { name: /이상 없음 · 오류 0, 워커 \d+, 알림 0/ });
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.click();
  await expect(page.getByRole('region', { name: '워커', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '알림 못 보냄 (24시간)' })).toBeVisible();
  const opened = await page.locator('section[aria-label]').evaluateAll((list) => list.map((el) => el.getAttribute('aria-label')));
  expect(opened.indexOf('처리 대기')).toBeLessThan(opened.indexOf('워커'));
  expect(opened.indexOf('워커')).toBeLessThan(opened.indexOf('사용자'));
  expect(order.indexOf('사용자')).toBeLessThan(order.indexOf('서버 그래프'));
  await expect(page.getByText('확인 필요', { exact: true })).toHaveCount(0);
});

test('admin console: abnormal strip lists what to check, a click scrolls to the section, and tabs show waiting counts', async ({ page }) => {
  await open(page, 'admin-strip-bad', true, '/?api=sample/api/v1&view=settings', 0, { more: 'data', todo: true });
  await row(page).click();
  const strip = page.getByRole('button', { name: /^확인 필요 \d+건/ });
  await expect(strip).toBeVisible();
  await expect(strip).toHaveText(/^확인 필요 \d+건 · 워커 \d+, /);                      // 건수가 항목별로 풀려 있다
  const box = (await strip.boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(60);                                          // 말줄임 없이 한두 줄에 들어온다
  expect(await strip.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(page.getByRole('region', { name: '워커', exact: true }).getByText('확인 필요', { exact: true })).toBeVisible();   // 색만이 아니라 글자 배지
  await expect(page.getByRole('region', { name: '저장 공간·AI 한도' }).getByText('확인 필요', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: /신고/ })).toHaveAccessibleName(/, 대기 2건$/);
  // 문제가 있는 구역이 정상 구역보다 위: 확인 필요 배지가 붙은 구역이 모두 배지 없는 구역보다 앞에 온다.
  const flags = await page.locator('section[aria-label]').evaluateAll((list) => list.map((el) => !!el.querySelector('h2 span') && /확인 필요/.test(el.querySelector('h2')?.textContent ?? '')));
  const lastFlag = flags.lastIndexOf(true);
  expect(lastFlag).toBeGreaterThanOrEqual(0);
  const sections = await page.locator('section[aria-label]').evaluateAll((list) => list.map((el) => el.getAttribute('aria-label')));
  expect(flags.slice(0, lastFlag + 1).filter(Boolean).length).toBeGreaterThan(0);
  expect(sections.indexOf('사용자')).toBeGreaterThan(lastFlag);
  expect(flags.indexOf(false)).toBeGreaterThan(flags.indexOf(true));
  await strip.click();                                                                  // 첫 이상 구역(워커)으로 이동·포커스
  await expect(page.getByRole('heading', { name: /워커/ })).toBeFocused();
  await expect(page.getByRole('region', { name: '워커', exact: true })).toBeInViewport();
  await noOverflow(page);
});

test('admin console: ops details (failure reason, overdue worker, DB size, AI limits, expiry) show, and a strip item for reports opens that tab', async ({ page }) => {
  await open(page, 'admin-more', true, '/?api=sample/api/v1&view=settings', 0, { more: 'data' });
  await row(page).click();
  const workers = page.getByRole('region', { name: '워커', exact: true });
  await workers.getByRole('button', { name: /확인 필요/ }).click();
  await expect(workers).toContainText('후보 조회 시간 초과(57014)');
  await expect(workers).toContainText('후보 조회 140ms');
  await expect(workers).toContainText('실행 누락');
  await unfold(page);
  await expect(page.getByRole('region', { name: '알림 못 보냄 (24시간)' })).toContainText('기기 만료(410)');
  await expect(page.getByRole('region', { name: /수집에 실패한 게시판/ })).toContainText('cscience-notice');
  await expect(page.getByRole('region', { name: /수집에 실패한 게시판/ })).toContainText('불러오기 실패');
  const storage = page.getByRole('region', { name: '저장 공간·AI 한도' });
  await expect(storage).toContainText('85%');
  await expect(storage).toContainText('Gemini 오늘 호출');
  await expect(storage).toContainText('한도 걸림 3');
  await expect(storage).toContainText('5건');
});

test('admin console: 방문·검색 numbers show under the problem sections, and a missing function hides only that section', async ({ page }) => {
  await open(page, 'admin-traffic', true, '/?api=sample/api/v1&view=settings', 0, { traffic: 'data' });
  await row(page).click();
  const traffic = page.getByRole('region', { name: '방문·검색', exact: true });
  await expect(traffic).toContainText('오늘 방문');
  await expect(traffic).toContainText('최근 7일 방문');
  await expect(traffic).toContainText('직전 7일 대비');
  await expect(traffic).toContainText('검색 클릭 (7일)');
  await expect(traffic).toContainText('성균관대 공지');
  await expect(traffic).toContainText('클릭 3 · 노출 40');
  const [trafficY, serverY] = await Promise.all([traffic.boundingBox(), page.getByRole('region', { name: '서버', exact: true }).first().boundingBox()]);
  expect(trafficY!.y).toBeLessThan(serverY!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('admin console: 방문·검색 hides quietly when admin_traffic does not exist yet', async ({ page }) => {
  await open(page, 'admin-traffic-missing', true, '/?api=sample/api/v1&view=settings', 0, { traffic: 'missing' });
  await row(page).click();
  await expect(page.getByRole('region', { name: '서버', exact: true }).first()).toBeVisible();
  await expect(page.getByRole('region', { name: '방문·검색', exact: true })).toHaveCount(0);
});

test('admin console: without admin_ops_more the rest is normal and only that part is hidden', async ({ page }) => {
  await open(page, 'admin-no-more', true, '/?api=sample/api/v1&view=settings', 0, { more: 'missing' });
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect(page.getByText('모두 정상')).toBeVisible();
  await expect(page.getByRole('region', { name: '저장 공간·AI 한도' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: /수집에 실패한 게시판/ })).toHaveCount(0);
  await unfold(page);
  await expect(page.getByRole('region', { name: '알림 못 보냄 (24시간)' })).toBeVisible();
});

test('admin console: the users note opens from the info button by keyboard and the analytics link stays', async ({ page }) => {
  await open(page, 'admin-info', true);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  const info = page.getByRole('button', { name: '사용자 숫자 안내' });
  await expect(page.getByText('사용 시각은 이 앱을 열어')).toHaveCount(0);
  await info.focus();
  await page.keyboard.press('Enter');
  await expect(info).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('사용 시각은 이 앱을 열어')).toBeVisible();
  await page.keyboard.press('Space');
  await expect(page.getByText('사용 시각은 이 앱을 열어')).toHaveCount(0);
  // 앱 머리 줄의 아이콘 단추(HEADER_ICON_BUTTON)와 같이 휴대폰 44px, 넓은 화면 36px.
  expect((await info.boundingBox())?.height).toBeGreaterThanOrEqual(test.info().project.name === 'admin-mobile' ? 44 : 36);
  await expect(page.getByRole('link', { name: /Cloudflare Web Analytics/ })).toBeVisible();
});

test('admin console: all-data screen (more + crowded) does not move either', async ({ page }) => {
  await trackShift(page);
  await open(page, 'admin-all-data', true, '/?api=sample/api/v1&view=settings', 400, { crowded: true, more: 'data' });
  await resetShift(page);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  await expect(page.getByRole('region', { name: '저장 공간·AI 한도' })).toContainText('Gemini 오늘 호출');
  await openCharts(page);
  await expect(page.getByRole('figure').first()).toBeVisible();
  await page.waitForTimeout(1200);
  const shift = await readShift(page);
  console.log(`[${test.info().project.name}] CLS all-data=${shift.toFixed(4)}`);
  expect(shift).toBeLessThan(0.02);
  await noOverflow(page);
});

test('admin console: the waiting-count badge on a tab never covers the tab text or icon, and the tab does not resize', async ({ page }) => {
  await open(page, 'admin-badge', true, '/?api=sample/api/v1&view=settings', 0, { crowded: true });
  await row(page).click();
  const tab = page.getByRole('radio', { name: /요청·문의/ });
  await expect(tab).toHaveAccessibleName(/, 대기 4건$/);
  await expect(tab).toBeVisible();
  const geometry = () => tab.evaluate((element) => {
    const rect = (node: Element) => { const r = node.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    const badge = [...element.querySelectorAll('[aria-hidden="true"]')].find((node) => /^\d+\+?$/.test(node.textContent ?? '') && getComputedStyle(node).display !== 'none');
    const label = [...element.querySelectorAll('span')].find((node) => node.children.length === 0 && node.textContent === '요청·문의');
    const icon = element.querySelector('svg');
    return { tab: rect(element), badge: badge && rect(badge), label: label && rect(label), icon: icon && rect(icon) };
  });
  const g = await geometry();
  expect(g.badge && g.label && g.icon).toBeTruthy();
  const overlap = (a: { l: number; t: number; r: number; b: number }, b: { l: number; t: number; r: number; b: number }) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.5 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5;
  expect(overlap(g.badge!, g.label!)).toBe(false);
  expect(overlap(g.badge!, g.icon!)).toBe(false);   // 휴대폰·PC 모두 배지가 아이콘에 닿지 않는다
  expect(g.badge!.l).toBeGreaterThanOrEqual(g.tab.l);
  expect(g.badge!.r).toBeLessThanOrEqual(g.tab.r);
  await noOverflow(page);
});

test('admin console: users list row meta uses " · " separators (no chips glued to text)', async ({ page }) => {
  await open(page, 'admin-users-meta', true);
  await row(page).click();
  await page.getByRole('radio', { name: '사용자' }).click();
  const item = page.getByText('김성대').locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," setting ")][1]');
  await expect(item).toContainText('사용 기록 없음 · ');
  await expect(item).not.toContainText('AI 키 없음  ');
  await noOverflow(page);
});

test('admin console: marking a feedback as handled moves it down, lowers the tab badge, and a failure puts it back', async ({ page }) => {
  await open(page, 'admin-feedback', true, '/?api=sample/api/v1&view=settings', 0, { feedback: 'rows' });
  await row(page).click();
  const tab = page.getByRole('radio', { name: /요청·문의/ });
  await expect(tab).toHaveAccessibleName(/, 대기 2건$/);
  await tab.click();
  const first = page.getByText('알림이 두 번 옵니다').locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," setting ")][1]');
  await first.getByRole('button', { name: '반영함', exact: true }).click();
  await expect(page.getByText('반영함 1건')).toBeVisible();
  await expect(first.getByText(/^반영함 · \d+월 \d+일$/)).toBeVisible();
  await expect(tab).toHaveAccessibleName(/, 대기 1건$/);
  await first.getByRole('button', { name: '되돌리기' }).click();
  await expect(page.getByText('반영함 1건')).toHaveCount(0);
  await expect(tab).toHaveAccessibleName(/, 대기 2건$/);
  await noOverflow(page);
});

test('admin console: a failed save restores the feedback row and shows a short error', async ({ page }) => {
  await open(page, 'admin-feedback-fail', true, '/?api=sample/api/v1&view=settings', 0, { feedback: 'fail' });
  await row(page).click();
  await page.getByRole('radio', { name: /요청·문의/ }).click();
  const item = page.getByText('알림이 두 번 옵니다').locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," setting ")][1]');
  await item.getByRole('button', { name: '반영함', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '바꾸지 못했습니다' })).toBeVisible();
  await expect(item.getByRole('button', { name: '반영함', exact: true })).toBeVisible();
  await expect(page.getByText(/^반영함 \d+건$/)).toHaveCount(0);
});

test('settings feedback: my past feedback shows kind, two-line body, date and status; hidden when there is none', async ({ page }) => {
  await open(page, 'user-mine', false, undefined, 0, { mine: true });
  await page.getByRole('link', { name: /^문의하기/ }).click();
  const section = page.getByRole('region', { name: '내가 남긴 문의' });
  await expect(section).toBeVisible();
  await expect(section).toContainText('반영했습니다 · 12월 6일');
  await expect(section).toContainText('확인 중');
  await expect(section).toContainText('문의 · 12월 5일');
  const body = section.getByText(/^푸시가 안 옵니다/);
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);      // 두 줄로 잘린다
  await noOverflow(page);
  await page.getByRole('textbox', { name: '내용' }).fill('새 문의입니다');
  await page.getByRole('button', { name: '보내기' }).click();
  await expect(page.getByText('보냈습니다. 감사합니다')).toBeVisible();
});

test('settings feedback: my_feedback is requested once per open and once per send, not on every shell re-render', async ({ page }) => {
  let calls = 0;
  page.on('request', (request) => { if (request.url().includes('/rpc/my_feedback')) calls += 1; });
  await open(page, 'user-mine', false, undefined, 0, { mine: true });
  await page.getByRole('link', { name: /^문의하기/ }).click();
  await expect(page.getByRole('region', { name: '내가 남긴 문의' })).toBeVisible();
  const opened = calls;
  expect(opened).toBe(1);
  // 셸이 다시 그려지게 하는 창 이벤트가 있어도 목록은 다시 받지 않는다.
  await page.evaluate(() => { window.dispatchEvent(new Event('resize')); window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
  await page.waitForTimeout(1500);
  expect(calls).toBe(opened);
  await page.getByRole('textbox', { name: '내용' }).fill('새 문의입니다');
  await page.getByRole('button', { name: '보내기' }).click();
  await expect(page.getByText('보냈습니다. 감사합니다')).toBeVisible();
  await expect.poll(() => calls).toBe(opened + 1);
});

test('settings feedback: without any past feedback (or without the new function) the section is hidden', async ({ page }) => {
  await open(page, 'user-none', false);
  await page.getByRole('link', { name: /^문의하기/ }).click();
  await expect(page.getByRole('textbox', { name: '내용' })).toBeVisible();
  await expect(page.getByRole('region', { name: '내가 남긴 문의' })).toHaveCount(0);
});

test('admin console: when only the status call fails, real failures from the records stay visible and the strip never says all normal', async ({ page }) => {
  await open(page, 'admin-status-fail', true, '/?api=sample/api/v1&view=settings', 0, { statusFail: true, more: 'data' });
  await row(page).click();
  await expect(page.getByRole('button', { name: /^확인 필요 \d+건/ })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('button', { name: /^확인 필요 \d+건 · .*워커 \d+/ })).toBeVisible();
  await expect(page.getByText('모두 정상')).toHaveCount(0);
  const workers = page.getByRole('region', { name: '워커', exact: true });
  await expect(workers).toContainText('불러오지 못했습니다');
  await expect(workers).toContainText('최근 실행 실패');
  await expect(page.getByText(/서버·워커 상태을 불러오지 못해서|서버·워커 상태를 불러오지 못해서/)).toBeVisible();
});

test('admin console: nothing loaded is never shown as "all normal"', async ({ page }) => {
  await open(page, 'admin-status-gap', true, '/?api=sample/api/v1&view=settings', 0, { statusFail: true, more: 'missing' });
  await row(page).click();
  await expect(page.getByText(/을 불러오지 못해서 확인하지 못했습니다|를 불러오지 못해서 확인하지 못했습니다/).first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('모두 정상')).toHaveCount(0);
});

test('admin console: first load, manual refresh and the 1-minute refresh all go status, overview, more, charts one at a time', async ({ page }) => {
  const track = { active: 0, peak: 0, order: [] as string[] };
  await open(page, 'admin-flow', true, '/?api=sample/api/v1&view=settings', 120, { more: 'data', track });
  await row(page).click();
  await openCharts(page);
  await expect(page.getByRole('figure').first()).toBeVisible({ timeout: 20000 });
  expect(track.order.slice(0, 5)).toEqual(['admin_ops_status', 'admin_overview', 'admin_ops_more', 'admin_list_client_errors', 'admin_ops_timeseries']);
  // 흐름 맨 끝의 동아리 신청·신고 조회 두 개까지 끝난 뒤부터 센다.
  await expect.poll(() => track.order.includes('admin_list_reported_club_posts'), { timeout: 15000 }).toBe(true);
  await page.waitForTimeout(600);   // 그 조회가 끝나 바퀴가 닫힐 때까지
  const before = track.order.length;
  const refresh = page.getByRole('button', { name: '화면 전체 새로고침' });
  await refresh.click();
  await refresh.click({ force: true }).catch(() => undefined);
  await expect.poll(() => track.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(before + 5);
  expect(track.order.slice(before, before + 5)).toEqual(['admin_ops_status', 'admin_overview', 'admin_ops_more', 'admin_list_client_errors', 'admin_ops_timeseries']);
  expect(track.peak).toBe(1);
});

test('admin users: time from tab click to first row (400ms mock latency)', async ({ page }) => {
  const users = { calls: [] as Array<{ filter: string | null; query: string; offset: number; at: number }> };
  await open(page, 'admin-time', true, '/?api=sample/api/v1&view=settings', 400, { users });
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  // 마우스를 올린 뒤 누르기까지 0.3초 걸린다고 본다(휴대폰은 올림이 없어 누르는 순간 시작).
  const usersTab = page.getByRole('radio', { name: '사용자' });
  const start = Date.now();
  await usersTab.hover();
  await page.waitForTimeout(300);
  await usersTab.click();
  await expect(page.getByText('김성대')).toBeVisible();
  const first = Date.now() - start - 300;
  const callAt = users.calls[0] ? users.calls[0].at - start : -1;
  console.log(`[${test.info().project.name}] users first row after click=${first}ms, rpc started +${callAt}ms`);
});

const openUsers = async (page: Page, users: NonNullable<MockOptions['users']>, delay = 0) => {
  await open(page, 'admin-users', true, '/?api=sample/api/v1&view=settings', delay, { users });
  await row(page).click();
  await page.getByRole('radio', { name: '사용자' }).click();
  await expect(page.getByText('김성대')).toBeVisible();
};

test('admin users: dormant and sanction badges, filters send p_filter and reset the page', async ({ page }) => {
  const users = { calls: [] as Array<{ filter: string | null; query: string; offset: number; at: number }> };
  await openUsers(page, users);
  await expect(page.getByText('사용자 5명')).toBeVisible();
  await expect(page.locator('.badge', { hasText: /^휴면$/ })).toHaveCount(2);
  await expect(page.locator('.badge', { hasText: /^제재$/ })).toHaveCount(2);
  // 기기가 있어 휴면은 아니지만 23일 전에 쓴 사람은 '오래 안 씀'만, 휴면은 '휴면'만(둘 다 달리지 않는다), 최근에 쓴 사람·기록 없는 사람은 없음.
  await expect(page.locator('.badge', { hasText: /^오래 안 씀$/ })).toHaveCount(1);
  await expect(page.locator('div.row, [class*=row]', { hasText: '정오래' }).locator('.badge', { hasText: /^휴면$/ })).toHaveCount(0);
  await expect(page.getByText('23일 전 사용')).toBeVisible();
  await expect(page.getByText('신고로 숨김 2 · 신고 3 · 차단됨 1')).toBeVisible();
  await expect(page.getByText('키 오류')).toBeVisible();
  expect(users.calls[0].filter).toBeNull();
  await page.getByRole('radio', { name: '휴면', exact: true }).click();
  await expect(page.getByText('사용자 2명')).toBeVisible();
  await expect(page.getByText('박제재')).toHaveCount(0);
  expect(users.calls.at(-1)).toMatchObject({ filter: 'dormant', offset: 0 });
  await page.getByRole('radio', { name: '제재', exact: true }).click();
  await expect(page.getByText('사용자 2명')).toBeVisible();
  await expect(page.getByText('이휴면')).toHaveCount(0);
  expect(users.calls.at(-1)).toMatchObject({ filter: 'sanctioned' });
  await page.getByRole('searchbox').fill('없는사람');
  await expect(page.getByText('찾는 사용자가 없습니다')).toBeVisible();
  await page.getByRole('searchbox').fill('');
  await page.getByRole('radio', { name: '전체', exact: true }).click();
  await expect(page.getByText('김성대')).toBeVisible();
  expect(users.calls.at(-1)).toMatchObject({ filter: null });
  await noOverflow(page);
});

test('admin users: empty filter result shows a one-line notice', async ({ page }) => {
  const users = { calls: [] as Array<{ filter: string | null; query: string; offset: number; at: number }> };
  await openUsers(page, users);
  await page.getByRole('radio', { name: '휴면', exact: true }).click();
  await page.getByRole('searchbox').fill('성대');       // 휴면 사용자 중 이름에 '성대'가 있는 사람은 없다
  await expect(page.getByText('찾는 사용자가 없습니다')).toBeVisible();
  await page.getByRole('searchbox').fill('');
  await expect(page.getByText('이휴면')).toBeVisible();
});

test('admin users: an old server response without the new fields shows no badges and does not break', async ({ page }) => {
  const users = { calls: [] as Array<{ filter: string | null; query: string; offset: number; at: number }>, legacy: true };
  await openUsers(page, users);
  await expect(page.locator('.badge', { hasText: /^휴면$/ })).toHaveCount(0);
  await expect(page.locator('.badge', { hasText: /^제재$/ })).toHaveCount(0);
  await expect(page.locator('.badge', { hasText: /^오래 안 씀$/ })).toHaveCount(0);   // dormant 필드가 없으면 휴면 여부를 모르니 달지 않는다
  await expect(page.getByText('키 오류')).toBeVisible();
});

test('admin users: typing is debounced (one call), and refetching keeps the previous rows instead of a loading placeholder', async ({ page }) => {
  const users = { calls: [] as Array<{ filter: string | null; query: string; offset: number; at: number }> };
  await openUsers(page, users, 300);
  const before = users.calls.length;
  await page.getByRole('searchbox').pressSequentially('dormant', { delay: 40 });
  // 입력이 끝나기 전에는 새 호출이 없고(300ms 디바운스), 새로 받는 동안에도 이전 줄이 그대로 있다(로딩 자리로 바뀌지 않는다).
  expect(users.calls.length).toBe(before);
  await page.waitForTimeout(450);
  await expect(page.getByText('김성대')).toBeVisible();
  await expect(page.getByLabel('불러오는 중')).toHaveCount(0);
  await expect(page.getByText('이휴면')).toBeVisible();
  await expect(page.getByText('김성대')).toHaveCount(0);
  expect(users.calls.length - before).toBe(1);
  expect(users.calls.at(-1)?.query).toBe('dormant');
});

test('admin users: hovering the users tab starts the list call before the click', async ({ page }) => {
  const users = { calls: [] as Array<{ filter: string | null; query: string; offset: number; at: number }> };
  await open(page, 'admin-warm', true, '/?api=sample/api/v1&view=settings', 0, { users });
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible();
  expect(users.calls.length).toBe(0);
  await page.getByRole('radio', { name: '사용자' }).hover();
  await expect.poll(() => users.calls.length).toBe(1);
  await page.getByRole('radio', { name: '사용자' }).click();
  await expect(page.getByText('김성대')).toBeVisible();
  expect(users.calls.length).toBe(1);   // 눌러 열 때 같은 쪽을 다시 받지 않는다(5초 안)
});

// 새로고침해도 관리자·설정 하위 쪽이 처음부터 그 자리에 그려져야 한다(설정 홈이 잠깐 비치지 않는다).
async function sampleReload(page: Page, path: string, ready: () => Promise<unknown>) {
  await page.addInitScript(() => {
    const w = window as unknown as { __frames: string[] };
    w.__frames = [];
    const tick = () => {
      const h1 = Array.from(document.querySelectorAll('h1')).map((el) => (el.textContent ?? '').trim()).join('|');
      const home = (document.querySelector('notice-app')?.textContent ?? '').includes('내 설정');
      const blank = h1.includes('관리자') && !document.querySelector('[role=radio],[aria-busy=true]');
      if ((home || blank) && !(w as unknown as { __dump?: string }).__dump) (w as unknown as { __dump?: string }).__dump = (document.querySelector('notice-app')?.textContent ?? '').slice(0, 300);
      w.__frames.push(`${location.search}#${h1}#${home ? 'home' : blank ? 'blank' : ''}`);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.reload();
  await ready();
  await page.waitForTimeout(300);
  return page.evaluate(() => (window as unknown as { __frames: string[] }).__frames);
}
test('reload on settings > admin never shows the settings home in between', async ({ page }) => {
  await mock(page, true, 300);
  // 실제 네트워크처럼 관리자 여부 확인은 조금 늦게 온다.
  await page.route('https://mock-admin.supabase.co/rest/v1/rpc/is_admin', async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.fulfill({ status: 200, contentType: 'application/json', body: 'true' }); });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-r'))]);
  // 두 번째 방문처럼 설정 캐시가 있어 설정이 바로 그려지는 상태(관리자 여부 확인은 아직 끝나지 않았다).
  await page.addInitScript((data) => {
    const req = indexedDB.open('keyval-store');
    req.onupgradeneeded = () => { req.result.createObjectStore('keyval'); };
    req.onsuccess = () => { const db = req.result; if (db.objectStoreNames.contains('keyval')) db.transaction('keyval', 'readwrite').objectStore('keyval').put({ version: 1, data }, 'settings-cache:admin-r'); };
  }, { profile: { programs: [], year: null, semester: null, enrollmentStatus: null, militaryService: null, onboardedAt: '2026-01-01T00:00:00Z', admissionYear: null, university3pInternshipSelected: null, deptInternshipDone: null, university3pInternshipDone: null, interests: '', wants: '', avoids: '' }, ai: { available: false, status: null, keys: [], prefs: { aiEnabled: true }, backfill: 0 }, keywords: [] });
  await page.goto('/?api=sample/api/v1&view=settings&section=admin');
  await expect(page.getByRole('heading', { name: '관리자', level: 1 })).toBeVisible();
  const frames = await sampleReload(page, '', async () => { await page.getByText('전체 가입').waitFor({ timeout: 8000 }).catch(() => undefined); });
  const bad = frames.filter((f) => f.endsWith('#home') || f.endsWith('#blank'));
  console.log('admin reload frames', frames.length, 'bad', bad.length, [...new Set(frames)].join(' || '));
  expect(bad).toEqual([]);
  expect(frames.every((f) => f.startsWith('?') ? /section=admin/.test(f) : true)).toBe(true);
});

/* 받기 전·받는 중·일시 실패 뒤 재시도 동안에는 오류·경고·'정상' 판정이 보이지 않고, 결과가 온 뒤에만 한 번 그려지는지 프레임(25ms)으로 기록한다. */
async function recordOps(page: Page, user: string, options: MockOptions, delay = 0) {
  await mock(page, true, delay, options);
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session(user))]);
  await page.addInitScript(() => {
    const frames: string[] = [];
    (window as unknown as { __ops: string[] }).__ops = frames;
    const kinds = (): string => {
      const text = document.body?.innerText ?? '';
      const strip = /확인 필요 \d+건/.test(text) ? 'warn' : /못해서 확인하지 못했습니다/.test(text) ? 'gap' : /모두 정상/.test(text) ? 'ok' : 'load';
      const failed = [...document.querySelectorAll('[role="alert"]')].filter((el) => /불러오지 못/.test(el.textContent ?? '') && el.getClientRects().length > 0).length;
      const flags = [...document.querySelectorAll('h2')].filter((el) => /확인 필요/.test(el.textContent ?? '')).length;
      return `strip:${strip} failed:${failed} flags:${flags}`;
    };
    setInterval(() => { if (location.search.includes('section=admin')) frames.push(kinds()); }, 25);
  });
  await page.goto('/?api=sample/api/v1&view=settings&section=admin');
  await expect(page.getByText(/모두 정상|확인 필요 \d+건|불러오지 못/).first()).toBeVisible({ timeout: 25000 });
  await page.waitForTimeout(600);
  const frames = await page.evaluate(() => (window as unknown as { __ops: string[] }).__ops);
  const seq: string[] = [];
  for (const f of frames) if (seq[seq.length - 1] !== f) seq.push(f);
  return seq;
}
const shown = (kind: string) => kind !== 'strip:load failed:0 flags:0';
const isError = (kind: string) => !/failed:0/.test(kind) || /strip:gap/.test(kind);
const settledAt = (seq: string[]) => seq.findIndex((kind) => /strip:(ok|warn)/.test(kind));

test('admin console: slow status call shows nothing but one loading state until it answers', async ({ page }) => {
  const seq = await recordOps(page, 'admin-slow', { more: 'data', statusDelay: 3000 });
  console.log('slow', seq.join(' > '));
  expect(settledAt(seq)).toBeGreaterThan(-1);
  expect(seq.slice(0, settledAt(seq)).filter(shown)).toEqual([]);
});

test('admin console: one failed status call is retried quietly and no error is drawn', async ({ page }) => {
  const seq = await recordOps(page, 'admin-retry', { more: 'data', statusFail: 1 });
  console.log('retry-status', seq.join(' > '));
  expect(seq.some(isError)).toBe(false);
  expect(settledAt(seq)).toBeGreaterThan(-1);
});

test('admin console: one failed more call is retried quietly and no error is drawn', async ({ page }) => {
  const seq = await recordOps(page, 'admin-retry-more', { more: 'data', moreFail: 1 });
  console.log('retry-more', seq.join(' > '));
  expect(seq.some(isError)).toBe(false);
  expect(settledAt(seq)).toBeGreaterThan(-1);
});

test('admin console: normal load draws the strip and sections once, after the result', async ({ page }) => {
  const seq = await recordOps(page, 'admin-fast', { more: 'data' });
  console.log('fast', seq.join(' > '));
  expect(seq.slice(0, settledAt(seq)).filter(shown)).toEqual([]);
  expect(seq.some(isError)).toBe(false);
});

test('admin console: when the retry fails too, the error shows only then', async ({ page }) => {
  const seq = await recordOps(page, 'admin-fail-twice', { more: 'data', statusFail: 2 });
  console.log('fail-twice', seq.join(' > '));
  expect(seq[0]).toBe('strip:load failed:0 flags:0');
  expect(seq.some(isError)).toBe(true);
});

test('사용자 줄은 복수전공이 있을 때만 학과를 보여 준다', async ({ page }) => {
  await openUsers(page, { calls: [] });
  await expect(page.getByText('복수전공 컴퓨터공학과, 경영학과')).toHaveCount(1);
  await expect(page.getByText('복수전공')).toHaveCount(1);   // 복수전공이 없는 나머지 사용자 줄에는 아무 말도 붙지 않는다
});

test('관리자 그래프 툴팁은 마우스에 바로 붙고 미끄러지는 전환이 없다', async ({ page }) => {
  await open(page, 'admin-chart-tip', true);
  await row(page).click();
  const figure = page.getByRole('figure').first();
  await expect(figure).toBeVisible();
  await figure.scrollIntoViewIfNeeded();
  await page.waitForTimeout(900);   // 그래프가 처음 그려지는 움직임이 끝난 뒤
  const box = await figure.getByRole('img').boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.4, box!.y + box!.height * 0.5);
  await page.mouse.move(box!.x + box!.width * 0.6, box!.y + box!.height * 0.5, { steps: 6 });
  const tip = figure.getByText(/ · \d+%/);
  await expect(tip).toBeVisible({ timeout: 1500 });
  const transition = await figure.evaluate((el) => [...el.querySelectorAll('div')].map((d) => getComputedStyle(d).transitionDuration).filter((v) => v && v !== '0s'));
  expect(transition).toEqual([]);   // 툴팁에 전환(0.4초)이 남아 있으면 마우스 뒤에서 늦게 따라온다
});


/* 오류 기록 구역 */
const errorsRegion = (page: Page) => page.getByRole('region', { name: '오류 기록 (3일)' });

test('admin errors: with recent errors the section comes first, strip counts it, rows expand to stack', async ({ page }) => {
  await open(page, 'admin-err-rows', true, '/?api=sample/api/v1&view=settings', 0, { errors: 'rows' });
  await row(page).click();
  const region = errorsRegion(page);
  await expect(region).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: /확인 필요 1건 · 오류 2종/ })).toBeVisible();
  // 문제가 있는 구역은 사용자·서버 구역보다 앞에 온다.
  const order = await page.evaluate(() => Array.from(document.querySelectorAll('section[aria-label]')).map((el) => el.getAttribute('aria-label')));
  expect(order.indexOf('오류 기록 (3일)')).toBe(0);
  await expect(region).toContainText('12회');
  await expect(region).toContainText('settings:notifications');
  await expect(region).toContainText('Samsung 모바일');
  await expect(region.getByText('at render')).toHaveCount(0);
  const first = region.getByRole('button').first();
  await expect(first).toHaveAttribute('aria-expanded', 'false');
  await first.click();
  await expect(first).toHaveAttribute('aria-expanded', 'true');
  await expect(region.getByText(/버전 abc1234/)).toBeVisible();
  // 스택은 펼친 뒤에도 '자세히'를 눌러야 보인다.
  await expect(region.getByText(/at render/)).toHaveCount(0);
  await region.getByRole('button', { name: '스택 자세히 보기' }).click();
  await expect(region.getByText(/at render/)).toBeVisible();
  // 긴 메시지는 잘리지 않고 최대 3줄까지 줄바꿈한다(한 줄 22px).
  const long = region.getByRole('button', { name: /refreshPush/ }).locator('span').first();
  const h = await long.evaluate((el) => el.getBoundingClientRect().height);
  expect(h).toBeGreaterThan(30);
  expect(h).toBeLessThanOrEqual(70);
  await noOverflow(page);
});

test('admin errors: no errors folds into the normal group with the empty message', async ({ page }) => {
  await open(page, 'admin-err-none', true, '/?api=sample/api/v1&view=settings', 0, { errors: undefined });
  await row(page).click();
  await expect(page.getByText('모두 정상')).toBeVisible({ timeout: 15000 });
  await expect(errorsRegion(page)).toHaveCount(0);
  await unfold(page);
  await expect(errorsRegion(page)).toContainText('최근 3일 오류가 없습니다');
});

test('admin errors: a failure retries once silently and never flashes the failure message', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __bad: number };
    w.__bad = 0;
    new MutationObserver(() => { if (document.body?.textContent?.includes('불러오지 못했습니다')) w.__bad += 1; }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const errorCalls = { n: 0 };
  await open(page, 'admin-err-once', true, '/?api=sample/api/v1&view=settings', 0, { errors: 'failOnce', errorCalls });
  await row(page).click();
  await expect(errorsRegion(page)).toBeVisible({ timeout: 20000 });
  expect(errorCalls.n).toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(() => (window as unknown as { __bad: number }).__bad)).toBe(0);
});

test('admin errors: a persistent failure shows retry inside the section only', async ({ page }) => {
  await open(page, 'admin-err-fail', true, '/?api=sample/api/v1&view=settings', 0, { errors: 'fail' });
  await row(page).click();
  const region = errorsRegion(page);
  await expect(region.getByRole('button', { name: '다시 시도' })).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('전체 가입')).toBeVisible();
});

test('admin errors: a missing function hides the section and the rest stays normal', async ({ page }) => {
  await open(page, 'admin-err-missing', true, '/?api=sample/api/v1&view=settings', 0, { errors: 'missing' });
  await row(page).click();
  await expect(page.getByText('모두 정상')).toBeVisible({ timeout: 20000 });
  await expect(errorsRegion(page)).toHaveCount(0);
});

test('admin errors: the placeholder holds the page still while errors load (no layout jump)', async ({ page }) => {
  await open(page, 'admin-err-slow', true, '/?api=sample/api/v1&view=settings', 0, { errors: 'slow' });
  await row(page).click();
  await expect(errorsRegion(page)).toBeVisible({ timeout: 20000 });
  await noOverflow(page);
});

// 캡처 전용(ERR_CAPS=저장 폴더일 때만 돈다): 휴대폰 412·태블릿 768·PC 1440, 라이트·다크.
test('admin errors: captures', async ({ page }, info) => {
  test.skip(!process.env.ERR_CAPS || info.project.name !== 'admin-mobile', 'capture only');
  for (const scheme of ['light', 'dark'] as const) {
    for (const [name, width, height] of [['phone', 412, 900], ['tablet', 768, 1024], ['pc', 1440, 900]] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await open(page, `admin-cap-${scheme}-${name}`, true, '/?api=sample/api/v1&view=settings', 0, { errors: 'rows' });
      await row(page).click();
      const region = errorsRegion(page);
      await expect(region).toBeVisible({ timeout: 20000 });
      await region.getByRole('button').first().click();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${process.env.ERR_CAPS}/errors-${name}-${scheme}.png`, fullPage: false });
    }
  }
});

/* 관리자 화면을 보다가 [업데이트]를 누르면: 다시 열린 문서도 설정 › 관리자이고, 중간에 설정 홈·빈 화면·오류가 비치지 않으며, 뒤로 가기는 설정 홈이다. 업데이트 줄은 내용을 가리거나 밀지 않는다. */
test('applying the update on settings > admin reopens the same admin screen without a flash', async ({ page }) => {
  await page.route(/virtual:pwa-register/, (route) => route.fulfill({
    contentType: 'text/javascript',
    body: 'export function registerSW(options) { window.testWorker = options; }',
  }));
  await mock(page, true, 300, { more: 'data' });
  await page.route('https://mock-admin.supabase.co/rest/v1/rpc/is_admin', async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.fulfill({ status: 200, contentType: 'application/json', body: 'true' }); });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-u'))]);
  await page.goto('/?api=sample/api/v1&view=settings');
  await settled(page);
  await row(page).click();
  await expect(page.getByRole('heading', { name: '관리자', level: 1 })).toBeVisible();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 10000 });
  await expect(page).toHaveURL(/section=admin/);

  // 업데이트 줄이 뜨기 전후로 내용 위치가 같고, 줄이 탭·단추를 가리지 않는다.
  const radio = page.getByRole('radio').first();
  const before = (await radio.boundingBox())!;
  await page.evaluate(() => (window as unknown as { testWorker: { onNeedRefresh: () => void } }).testWorker.onNeedRefresh());
  const bar = page.locator('.update-bar');
  await expect(bar.getByRole('button', { name: '업데이트' })).toBeVisible();
  const after = (await radio.boundingBox())!;
  expect(after.y).toBe(before.y);
  const barBox = (await bar.boundingBox())!;
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  for (const target of await page.getByRole('radio').all()) {
    const box = await target.boundingBox();
    if (box && box.y < page.viewportSize()!.height) expect(overlaps(box, barBox)).toBe(false);
  }
  await noOverflow(page);

  // 다시 열린 문서에서 프레임을 기록한다.
  await page.evaluate(() => { sessionStorage.setItem('__rec', '1'); });
  await page.addInitScript(() => {
    const w = window as unknown as { __frames: string[] };
    w.__frames = [];
    const tick = () => {
      const text = document.querySelector('notice-app')?.textContent ?? '';
      const h1 = Array.from(document.querySelectorAll('h1')).map((el) => (el.textContent ?? '').trim()).join('|');
      const home = text.includes('내 설정');
      const blank = h1.includes('관리자') && !document.querySelector('[role=radio],[aria-busy=true]');
      const err = text.includes('확인하지 못했습니다');
      w.__frames.push(`${location.search}#${h1}#${home ? 'home' : blank ? 'blank' : err ? 'error' : ''}`);
      setTimeout(tick, 25);
    };
    setTimeout(tick, 0);
  });
  const updated = page.waitForEvent('load');
  await bar.getByRole('button', { name: '업데이트' }).click();
  await updated;
  await expect(page.getByRole('heading', { name: '관리자', level: 1 })).toBeVisible();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 10000 });
  await expect(page).toHaveURL(/section=admin/);
  await page.waitForTimeout(300);
  const frames = await page.evaluate(() => (window as unknown as { __frames: string[] }).__frames);
  const bad = frames.filter((f) => /#(home|blank|error)$/.test(f));
  console.log('admin update frames', frames.length, 'bad', bad.length, [...new Set(frames)].join(' || '));
  expect(bad).toEqual([]);
  await expect(page.locator('.update-bar')).toHaveCount(0);

  await page.goBack();
  await expect(page.getByRole('heading', { name: '설정', exact: true, level: 1 })).toBeVisible();
  await expect(page).not.toHaveURL(/section=admin/);
});

test('admin chunk failure offers reload without an unhandled warmup error', async ({ page }) => {
  const failures: string[] = [];
  page.on('pageerror', error => failures.push(error.name));
  const chunk = /\/src\/admin\/admin-console\.tsx(?:\?.*)?$/;
  await page.route(chunk, route => route.abort());
  const missed = page.waitForEvent('requestfailed', request => chunk.test(request.url()));
  await open(page, 'admin-a', true);
  await missed;
  await row(page).click();
  const reload = page.getByRole('button', { name: '관리자 화면 다시 불러오기' });
  await expect(reload).toBeVisible();
  await page.unroute(chunk);
  await page.evaluate(() => window.dispatchEvent(new Event("vite:preloadError", { cancelable: true })));
  await reload.click();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  expect(failures).toEqual([]);
});


test('admin console: operator requests - approve existing, approve new with a club, reject with a reason, and quick register', async ({ page }) => {
  const clubCalls: unknown[][] = [];
  await open(page, 'admin-user', true, '/?api=sample/api/v1&view=settings', 0, { clubReq: true, clubCalls });
  await row(page).click();
  await page.getByRole('radio', { name: /요청·문의/ }).click();
  const section = page.getByRole('region', { name: '동아리 운영진 신청' });
  await expect(section).toContainText('코딩 동아리');
  await expect(section).toContainText('chair@example.com');
  await expect(page.getByRole('radio', { name: /요청·문의, 대기 2건/ })).toBeVisible();
  // 기존 동아리는 승인 한 번.
  await section.getByRole('button', { name: '승인' }).first().click();
  await expect(section.getByText('코딩 동아리')).toHaveCount(0);
  // 새 동아리는 연결할 동아리를 고르기 전에는 승인하지 않는다.
  await section.getByRole('button', { name: '승인' }).click();
  await section.getByRole('button', { name: '승인하기' }).click();
  await expect(section.getByRole('alert')).toContainText('연결할 동아리');
  await section.getByRole('button', { name: /^연결할 동아리:/ }).click();
  await section.getByRole('button', { name: '독서 학회 (학회)' }).click();
  await section.getByRole('button', { name: '승인하기' }).click();
  await expect(section).toContainText('대기 중인 신청이 없습니다');
  expect(clubCalls.map(([name, body]) => [name, (body as Record<string, unknown>).p_id, (body as Record<string, unknown>).p_approve, (body as Record<string, unknown>).p_club_id])).toEqual([['decide', 11, true, null], ['decide', 12, true, 2]]);
});

test('admin console: rejecting an operator request sends the reason, and quick register posts as a submission', async ({ page }) => {
  const clubCalls: unknown[][] = [];
  await open(page, 'admin-user', true, '/?api=sample/api/v1&view=settings', 0, { clubReq: true, clubCalls });
  await row(page).click();
  await page.getByRole('radio', { name: /요청·문의/ }).click();
  const section = page.getByRole('region', { name: '동아리 운영진 신청' });
  await section.getByRole('button', { name: '거절' }).first().click();
  await section.getByLabel('거절 이유 (선택)').fill('확인이 안 됩니다');
  await section.getByRole('button', { name: '거절하기' }).click();
  await expect(section.getByText('chair@example.com')).toHaveCount(0);
  expect((clubCalls[0][1] as Record<string, unknown>)).toMatchObject({ p_id: 11, p_approve: false, p_reason: '확인이 안 됩니다' });
  const quick = page.getByRole('region', { name: '동아리 빠른 등록' });
  await quick.getByRole('button', { name: '올리기' }).click();
  await expect(quick.getByRole('alert')).toContainText('동아리를 골라');
  await quick.getByRole('button', { name: /^동아리:/ }).click();
  await quick.getByRole('button', { name: '코딩 동아리 (중앙동아리)' }).click();
  await quick.getByLabel('인스타그램 게시물 주소').fill('https://example.com/p/abc');
  await quick.getByRole('button', { name: '올리기' }).click();
  await expect(quick.getByRole('alert')).toContainText('인스타그램');
  await quick.getByLabel('인스타그램 게시물 주소').fill('https://www.instagram.com/p/Cabc123/');
  await quick.getByRole('switch', { name: '상시 모집' }).click();
  await quick.getByRole('button', { name: '올리기' }).click();
  await expect(quick.getByRole('status')).toContainText('제보로 올렸습니다');
  expect(clubCalls[1][1]).toMatchObject({ p_club_name: '코딩 동아리', p_category: 'central', p_always_open: true, p_deadline: null, p_instagram_url: 'https://www.instagram.com/p/Cabc123/' });
});

test('normal account never sees the operator request section', async ({ page }) => {
  await open(page, 'plain-user', false);
  await expect(page.getByText('동아리 운영진 신청')).toHaveCount(0);
  await expect(page.getByText('동아리 빠른 등록')).toHaveCount(0);
  await expect(page.getByText('신고된 동아리 공고')).toHaveCount(0);
});


test('admin console: reported club posts - problem first, dismiss/close/hide each ask first', async ({ page }) => {
  const clubCalls: unknown[][] = [];
  await open(page, 'admin-user', true, '/?api=sample/api/v1&view=settings', 0, { clubReports: true, clubCalls });
  await row(page).click();
  await expect(page.getByRole('radio', { name: /신고, 대기 4건/ })).toBeVisible();
  await page.getByRole('radio', { name: /^신고/ }).click();
  const section = page.getByRole('region', { name: '신고된 동아리 공고' });
  const titles = section.locator('p.font-medium');
  await expect(titles.first()).toContainText('의심스러운 글');
  await expect(section.getByText('확인 필요')).toBeVisible();
  await expect(section).toContainText('공식 · 운영진 글');
  await expect(section).not.toContainText(/\b(share|operator)\b/);
  const first = () => section.locator('div.min-w-0').first().locator('xpath=..');
  await first().getByRole('button', { name: '문제없음' }).click();
  await first().getByRole('button', { name: '문제없음' }).last().click();
  await expect(section.getByText('의심스러운 글')).toHaveCount(0);
  await first().getByRole('button', { name: '마감' }).click();
  await first().getByRole('button', { name: '마감' }).last().click();
  await expect(section.getByText('세 번째 글')).toHaveCount(0);
  await first().getByRole('button', { name: '숨기기' }).click();
  await first().getByRole('button', { name: '숨기기' }).last().click();
  await expect(section.getByText('숨긴 글')).toBeVisible();
  await section.getByRole('button', { name: '다시 보이기 · 외부 연합 동아리' }).click();
  await section.getByRole('button', { name: '다시 보이기 · 외부 연합 동아리' }).last().click();
  await expect(section).toContainText('신고된 동아리 공고가 없습니다');
  expect(clubCalls.map(([, b]) => [(b as Record<string, string>).p_notice_id, (b as Record<string, string>).p_action ?? (b as Record<string, string>).p_source_id])).toEqual([['club-campus/2', 'dismiss'], ['club-campus/3', 'close'], ['club-campus/1', 'hide']].concat([['club-flagged/4', 'club-federation']] as never));
});

test('admin console: reported post photos - shows swapped ones, tells failure from none, and retries', async ({ page }) => {
  await open(page, 'admin-user', true, '/?api=sample/api/v1&view=settings', 0, { clubReports: true, clubCalls: [] });
  await row(page).click();
  await page.getByRole('radio', { name: /^신고/ }).click();
  const section = page.getByRole('region', { name: '신고된 동아리 공고' });
  const item = (title: string) => section.locator('p.font-medium', { hasText: title }).locator('xpath=../..');
  await item('의심스러운 글').getByRole('button', { name: '사진 보기' }).click();
  await expect(page.getByRole('img', { name: '올린 사진 1' })).toBeAttached();
  await expect(page.getByText('올린 뒤 바뀜')).toBeVisible();
  await item('조용한 글').getByRole('button', { name: '사진 보기' }).click();
  await expect(page.getByText('올린 사진이 없습니다')).toHaveCount(1);
  await item('세 번째 글').getByRole('button', { name: '사진 보기' }).click();
  await expect(page.getByText('사진을 불러오지 못했습니다')).toBeVisible();
  await page.getByRole('button', { name: '다시 시도' }).click();
  await expect(page.getByText('올린 사진이 없습니다')).toHaveCount(2);
});

test('admin console: the push link opens new club posts, flagged ones readable, hide and restore ask first', async ({ page }) => {
  const clubCalls: unknown[][] = [];
  await mock(page, true, 0, { newClubs: true, clubCalls });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-user'))]);
  await page.goto('/?api=sample/api/v1&view=settings&section=admin&tab=reports');
  const section = page.getByRole('region', { name: '새 모집 글' });
  await expect(section.getByText('성경 공부')).toBeVisible();
  await expect(section.getByText('확인 필요')).toBeVisible();
  await section.getByRole('button', { name: '숨기기' }).click();
  await section.getByRole('button', { name: '숨기기' }).last().click();
  await expect.poll(() => clubCalls.map(([name]) => name)).toEqual(['resolve']);
  await section.getByRole('button', { name: '다시 보이기 · 동아리·학회' }).click();
  await section.getByRole('button', { name: '다시 보이기 · 동아리·학회' }).last().click();
  await expect.poll(() => clubCalls.map(([name]) => name)).toEqual(['resolve', 'restore']);
});

test('admin console: a waiting club post is approved in one confirm, an edit shows before and after and goes back with a reason', async ({ page }) => {
  const clubCalls: unknown[][] = [];
  await mock(page, true, 0, { pendingClubs: true, clubCalls });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-user'))]);
  await page.goto('/?api=sample/api/v1&view=settings&section=admin&tab=reports');
  const section = page.getByRole('region', { name: '확인할 모집 글' });
  await expect(section.getByText('전: 앞 글')).toBeVisible();
  await expect(section.getByText('후: 바뀐 글')).toBeVisible();
  await expect(section.getByText('후: 독서 부원 모집')).toHaveCount(0);   // 바뀌지 않은 칸은 보이지 않는다
  const fresh = section.getByRole('group', { name: '로봇 부원 모집' }), edited = section.getByRole('group', { name: '독서 부원 모집' });
  await fresh.getByRole('button', { name: '올리기' }).click();
  await fresh.getByRole('button', { name: '올리기' }).last().click();
  await expect.poll(() => clubCalls.filter(([name]) => name === 'approve')).toEqual([['approve', { p_ref: 'review/11', p_version: 1 }]]);
  await expect(section.getByText('전: 앞 글')).toBeVisible();
  await edited.getByRole('button', { name: '돌려보내기' }).click();   // 이유 고르기를 펼친다
  await expect(edited.getByRole('button', { name: '돌려보내기' })).toBeDisabled();
  await expect(edited.getByText('이유를 고르면 돌려보낼 수 있습니다')).toBeVisible();
  await edited.getByRole('radio', { name: '광고·홍보성 글입니다' }).click();
  await edited.getByRole('button', { name: '돌려보내기' }).click();
  await expect.poll(() => clubCalls.filter(([name]) => name === 'reject')).toEqual([['reject', { p_ref: 'review/12', p_version: 4, p_reason: 'ad' }]]);
  await expect(section.getByText('확인할 모집 글이 없습니다')).toBeVisible();
});

/* ── 동아리 모집 글 승인(더미 데이터) ── */
const ALERT_URL = '/?api=sample/api/v1&view=settings&section=admin&tab=reports';   // 관리자 알림이 여는 주소
async function openQueue(page: Page, queue: Queue) {
  await mock(page, true, 0, { queue });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-user'))]);
  await page.goto(ALERT_URL);
  return page.getByRole('region', { name: '확인할 모집 글' });
}
const item = (section: ReturnType<Page['getByRole']>, name: string) => section.getByRole('group', { name, exact: true });

test('approval queue: from the alert link, photos open large and approving takes two presses, then the count drops', async ({ page }) => {
  const queue: Queue = { rows: dummyQueue(), calls: [] };
  const section = await openQueue(page, queue);
  await expect(section.getByText('12건')).toBeVisible();
  const first = item(section, '로봇 동아리 부원 모집');
  await expect(first).toBeInViewport();
  await expect(first.getByRole('img')).toHaveCount(3);
  // 사진을 누르면 새 탭에서 원본 크기로 열린다.
  const photo = first.getByRole('link', { name: '올린 사진 1' });
  await expect(photo).toHaveAttribute('target', '_blank');
  await page.context().route('https://mock-admin.supabase.co/storage/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO }));
  const popup = page.waitForEvent('popup');
  await photo.click();
  const opened = await popup;
  await opened.waitForLoadState();
  expect(opened.url()).toContain('review/1-1.svg');
  await opened.close();
  await first.getByRole('button', { name: '올리기', exact: true }).click();
  await first.getByRole('button', { name: '올리기', exact: true }).click();
  await expect(section.getByRole('status').filter({ hasText: '글을 올렸습니다' })).toBeVisible();
  await expect(first).toHaveCount(0);
  await expect(section.getByText('11건')).toBeVisible();
  expect(queue.calls).toEqual([['approve', { p_ref: 'review/1', p_version: 1 }]]);
  await noOverflow(page);
});

test('approval queue: rejecting needs a reason, and the keyboard can do both actions', async ({ page }) => {
  const queue: Queue = { rows: dummyQueue(), calls: [] };
  const section = await openQueue(page, queue);
  const walk = item(section, '산책 모임');
  await walk.getByRole('button', { name: '돌려보내기' }).focus();
  await page.keyboard.press('Enter');
  await expect(walk.getByRole('group', { name: '돌려보내기' })).toBeFocused();
  await expect(walk.getByText('이유를 고르면 돌려보낼 수 있습니다')).toBeVisible();
  await expect(walk.getByRole('button', { name: '돌려보내기', exact: true })).toBeDisabled();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(walk.getByRole('radio', { name: '내용이 부족합니다' })).toBeChecked();
  await walk.getByRole('button', { name: '돌려보내기', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(walk).toHaveCount(0);
  const band = item(section, '밴드 새 공연 팀');
  await band.getByRole('button', { name: '올리기', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(band.getByRole('group', { name: '올리기' })).toBeFocused();   // Enter를 누르고 있어도 확인까지 가지 않는다
  await page.keyboard.press('Tab');   // 취소
  await page.keyboard.press('Tab');   // 올리기
  await page.keyboard.press('Enter');
  await expect(band).toHaveCount(0);
  expect(queue.calls).toEqual([['reject', { p_ref: 'review/2', p_version: 1, p_reason: 'info' }], ['approve', { p_ref: 'review/5', p_version: 1 }]]);
});

test('approval queue: a changed post says so on its row, a network failure can be retried, a double press sends once', async ({ page }) => {
  const queue: Queue = { rows: dummyQueue(), calls: [], fail: 'changed' };
  const section = await openQueue(page, queue);
  const walk = item(section, '산책 모임');
  const approve = async () => {
    await walk.getByRole('button', { name: '올리기', exact: true }).click();
    await walk.getByRole('button', { name: '올리기', exact: true }).click();
  };
  await approve();
  await expect(walk.getByRole('alert')).toHaveText('그사이 내용이 바뀌었습니다. 다시 확인해 주세요');
  await expect(walk.getByText('올린 사람이 방금 고친 글입니다.')).toBeVisible();
  await expect(walk).toBeFocused();   // 카드 처음부터 다시 본다
  queue.fail = 'offline';
  await approve();
  await expect(walk.getByRole('alert')).toHaveText('처리하지 못했습니다. 다시 시도해 주세요');
  queue.delay = 400;
  await walk.getByRole('button', { name: '올리기', exact: true }).click();
  await walk.getByRole('button', { name: '올리기', exact: true }).dblclick();
  await expect(walk).toHaveCount(0);
  expect(queue.calls.map(([name, body]) => [name, body.p_version])).toEqual([['approve', 1], ['approve', 2], ['approve', 2]]);
});

test('approval queue: nothing waiting is said in words', async ({ page }) => {
  const section = await openQueue(page, { rows: [], calls: [] });
  await expect(section.getByText('확인할 모집 글이 없습니다')).toBeVisible();
});

test('approval queue: photos must load before approving, a flagged post says why, errors are red and buttons sit under the content', async ({ page }) => {
  const queue: Queue = { rows: dummyQueue(), calls: [] };
  await mock(page, true, 0, { queue });
  let broken = true;
  await page.route('**/storage/v1/object/sign/club-media/**', (route) => broken && route.request().method() === 'GET' ? route.fulfill({ status: 404, body: '' }) : route.fallback());
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-user'))]);
  await page.goto(ALERT_URL);
  const section = page.getByRole('region', { name: '확인할 모집 글' });
  const first = item(section, '로봇 동아리 부원 모집');
  const approve = first.getByRole('button', { name: '올리기', exact: true });
  const why = first.getByText('사진을 불러오지 못했습니다. 다시 불러와야 올릴 수 있습니다');
  await expect(why).toBeVisible();
  await expect(first.locator('p').filter({ hasText: '불러' })).toHaveCount(1);   // 같은 뜻의 안내는 한 줄
  await expect(approve).toBeDisabled();
  expect(await why.evaluate((el) => getComputedStyle(el).color)).not.toBe(await first.getByText('본문', { exact: true }).evaluate((el) => getComputedStyle(el).color));
  broken = false;
  await first.getByRole('button', { name: '다시 시도' }).click();
  await expect(approve).toBeEnabled();
  expect((await approve.boundingBox())!.y).toBeGreaterThan((await first.getByRole('img').last().boundingBox())!.y);
  const flagged = item(section, '말씀 읽기 모임');
  await flagged.getByRole('button', { name: '올리기', exact: true }).click();
  await expect(flagged.getByText('종교·정치 내용일 수 있습니다. 그래도 올릴까요?')).toBeVisible();
  await expect(flagged.getByText('가상 동아리 4', { exact: true })).toBeVisible();
  await noOverflow(page);
});

test('approval queue: links open only when http(s) and show their real domain, and a long club name keeps the title in the question', async ({ page }) => {
  const rows = dummyQueue();
  const longName = '아주긴이름을가진가상의융합창업로봇인공지능연구학술동아리와친구들';
  rows[0] = { ...rows[0]!, club_name: longName, photos: 0, next: { ...rows[0]!.next, apply_url: 'https://forms.gle@evil.example/x', instagram_url: 'javascript:alert(1)' } };
  const section = await openQueue(page, { rows, calls: [] });
  const first = item(section, '로봇 동아리 부원 모집');
  const link = first.getByRole('link', { name: 'https://forms.gle@evil.example/x' });
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(first.getByText('실제 도메인 evil.example')).toBeVisible();
  await expect(first.getByText('javascript:alert(1)')).toBeVisible();
  await expect(first.locator('a[href^="javascript" i]')).toHaveCount(0);
  await first.getByRole('button', { name: '올리기', exact: true }).click();
  // 동아리 이름은 제목과 다른 줄이라 잘리지 않는다.
  const name = first.getByRole('group', { name: '올리기' }).getByText(longName, { exact: true });
  await expect(name).toBeInViewport({ ratio: 1 });
  expect(await name.evaluate((el) => el.scrollHeight <= el.clientHeight + 1 || el.clientHeight === 0)).toBe(true);
  await noOverflow(page);
});

test('approval queue: buttons stay together and 44px tall, the question fits on screen, and a double press does not approve', async ({ page }) => {
  const queue: Queue = { rows: dummyQueue(), calls: [] };
  const section = await openQueue(page, queue);
  const walk = item(section, '산책 모임');
  const reject = walk.getByRole('button', { name: '돌려보내기', exact: true });
  const approve = walk.getByRole('button', { name: '올리기', exact: true });
  const pair = async (a: typeof reject, b: typeof reject) => {
    const [x, y] = [(await a.boundingBox())!, (await b.boundingBox())!];
    const gap = y.x - (x.x + x.width);
    expect(gap).toBeGreaterThanOrEqual(8);
    expect(gap).toBeLessThanOrEqual(16);
  };
  const tall = async () => {
    const short = await section.locator('button, a[href]').evaluateAll((list) => list.filter((el) => el.getClientRects().length && el.getBoundingClientRect().height < 43.5).map((el) => el.textContent));
    expect(short).toEqual([]);
  };
  await tall();
  await pair(reject, approve);
  // 화면 맨 아래(탭 막대 바로 위)에서 눌러도 물음이 다 보인다.
  await approve.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await page.evaluate(() => window.scrollBy(0, -70));
  await approve.dblclick();
  const ask = walk.getByRole('group', { name: '올리기' });
  const confirm = ask.getByRole('button', { name: '올리기' });
  await expect(ask).toBeInViewport({ ratio: 1 });
  expect(await confirm.evaluate((el) => { const box = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2)); })).toBe(true);
  await expect(reject).toBeHidden();
  await pair(ask.getByRole('button', { name: '취소' }), confirm);
  await tall();
  expect(queue.calls).toEqual([]);
  await ask.getByRole('button', { name: '취소' }).click();
  await reject.click();
  await walk.getByRole('radio', { name: '내용이 부족합니다' }).click();
  await walk.getByRole('button', { name: '취소' }).click();
  await reject.click();
  await expect(walk.getByRole('radio', { checked: true })).toHaveCount(0);   // 다시 열면 아무것도 골라져 있지 않다
  await expect(walk.getByRole('button', { name: '돌려보내기', exact: true })).toBeDisabled();
  await pair(walk.getByRole('button', { name: '취소' }), walk.getByRole('button', { name: '돌려보내기', exact: true }));
  await tall();
  await noOverflow(page);
});

const openPages = async (page: Page, pager: Pages) => {
  await open(page, 'admin-pages', true, '/?api=sample/api/v1&view=settings', 0, { pager });
  await row(page).click();
  await page.getByRole('radio', { name: '사용자' }).click();
  await expect(page.getByText('user0@example.com', { exact: true })).toBeVisible();
};
const pagerOf = (page: Page) => page.getByRole('navigation', { name: '사용자 목록 쪽' });
const first = (page: Page, n: number) => page.getByText(`user${(n - 1) * 50}@example.com`, { exact: true });

test('admin pager: one page hides it, two pages move between first and last', async ({ page }) => {
  const pager: Pages = { total: 10, offsets: [] };
  await openPages(page, pager);
  await expect(pagerOf(page)).toHaveCount(0);
  pager.total = 51;
  await page.getByRole('radio', { name: '제재', exact: true }).click();
  await page.getByRole('radio', { name: '전체', exact: true }).click();
  await page.reload();
  await expect(first(page, 1)).toBeVisible({ timeout: 15000 });
  const nav = pagerOf(page);
  await expect(nav.getByRole('button', { name: '이전 쪽' })).toBeDisabled();
  await nav.getByRole('button', { name: '다음 쪽' }).click();
  await expect(first(page, 2)).toBeInViewport();
  await expect(nav.getByRole('status')).toHaveText('2쪽 중 2쪽');
  await expect(nav.getByRole('button', { name: '다음 쪽' })).toBeDisabled();
});

test('admin pager: twelve pages keep the next button in place, show a short number row on wide screens, and filters go back to page 1', async ({ page }) => {
  const pager: Pages = { total: 600, offsets: [] };
  await openPages(page, pager);
  const nav = pagerOf(page);
  const next = nav.getByRole('button', { name: '다음 쪽' });
  const prev = nav.getByRole('button', { name: '이전 쪽' });
  const wide = (page.viewportSize()?.width ?? 0) >= 1024;
  await next.scrollIntoViewIfNeeded();
  const at = async () => { const box = (await next.boundingBox())!; const left = (await prev.boundingBox())!; return { x: box.x, width: box.width, height: box.height, gap: box.x - left.x - left.width }; };
  const start = await at();
  expect(start.height).toBeGreaterThanOrEqual(44);
  expect(start.width).toBeGreaterThanOrEqual(44);
  expect(start.gap).toBeLessThan(wide ? 380 : 120);   // 화면 양 끝으로 벌어지지 않는다
  // 키보드: 초점은 다음에 남고 Enter로 넘긴다. 넘긴 뒤 목록 처음이 보인다.
  await next.focus();
  await page.keyboard.press('Enter');
  await expect(first(page, 2)).toBeInViewport();
  await expect(next).toBeFocused();
  expect((await at()).x).toBeCloseTo(start.x, 0);
  if (wide) {
    for (const n of [5, 7, 12]) {
      await nav.getByRole('button', { name: `${n === 7 ? 6 : n}쪽`, exact: true }).click();
      await expect(nav.locator('[aria-current="page"]')).toHaveText(String(n === 7 ? 6 : n));
      await expect(nav.locator('li')).toHaveCount(7);
      await next.scrollIntoViewIfNeeded();
      expect((await at()).x).toBeCloseTo(start.x, 0);
    }
  } else {
    await expect(nav.locator('ul')).toBeHidden();
    await expect(nav.getByText('2 / 12')).toBeVisible();
    for (let n = 3; n <= 12; n += 1) { await next.click(); await expect(first(page, n)).toBeVisible(); }
    await next.scrollIntoViewIfNeeded();
    expect((await at()).x).toBeCloseTo(start.x, 0);
  }
  await expect(next).toBeDisabled();
  const calls = pager.offsets.length;
  await next.click({ force: true });   // 끝 쪽에서는 눌러도 아무것도 안 한다
  expect(pager.offsets.length).toBe(calls);
  await page.getByRole('radio', { name: '휴면', exact: true }).click();
  await expect(first(page, 1)).toBeVisible();
  await expect(nav.getByRole('status')).toHaveText('6쪽 중 1쪽');
  expect(pager.offsets.at(-1)).toBe(0);
  await noOverflow(page);
});

test('admin pager: a fast double click moves one page and keeps the previous rows while loading', async ({ page }) => {
  const pager: Pages = { total: 600, offsets: [] };
  await openPages(page, pager);
  pager.delay = 600;
  const nav = pagerOf(page);
  await nav.getByRole('button', { name: '다음 쪽' }).dblclick();
  await expect(nav).toHaveAttribute('aria-busy', 'true');
  await expect(first(page, 1)).toBeVisible();
  await expect(first(page, 2)).toBeVisible();
  await expect(nav.getByRole('status')).toHaveText('12쪽 중 2쪽');
  expect(pager.offsets.filter((offset) => offset > 0)).toEqual([50]);
});

test('admin pager: when a page fails to load the pager stays and goes back', async ({ page }) => {
  const pager: Pages = { total: 120, offsets: [], failOffset: 50 };
  await openPages(page, pager);
  const nav = pagerOf(page);
  await nav.getByRole('button', { name: '다음 쪽' }).click();
  await expect(page.getByText('불러오지 못했습니다.')).toBeVisible({ timeout: 15000 });
  await expect(nav.getByRole('status')).toHaveText('3쪽 중 2쪽');
  await nav.getByRole('button', { name: '이전 쪽' }).click();
  await expect(first(page, 1)).toBeVisible();
});

// 창(휴대폰)과 목록 칸(PC) 둘 다의 스크롤 위치.
const tops = (page: Page) => page.evaluate(() => [Math.round(scrollY), Math.round(document.querySelector('.list-pane')?.scrollTop ?? 0)]);
const scrollDown = async (page: Page) => {
  await page.evaluate(() => { scrollTo(0, 600); document.querySelector('.list-pane')?.scrollTo(0, 600); });
  expect(Math.max(...await tops(page))).toBeGreaterThan(100);
};

test('admin scroll: entering from a scrolled settings home starts at the top', async ({ page }) => {
  await open(page, 'admin-top', true, '/?api=sample/api/v1&view=settings', 0, { more: 'data' });
  await row(page).scrollIntoViewIfNeeded();
  expect(Math.max(...await tops(page))).toBeGreaterThan(0);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(500);
  expect(await tops(page)).toEqual([0, 0]);
});

test('admin scroll: switching tabs starts at the top', async ({ page }) => {
  await open(page, 'admin-tabtop', true, '/?api=sample/api/v1&view=settings', 0, { more: 'data', pager: { total: 60, offsets: [] } });
  await row(page).click();
  const tab = (name: string) => page.getByRole('radio', { name }).evaluate((el: HTMLElement) => el.click());   // 누르려고 화면을 밀지 않는다
  // 권한 확인 중의 탭 줄은 곧 다시 그려진다. 거기서 누르면 떨어져 나간 단추를 누를 수 있어 운영 탭이 뜬 뒤에 누른다.
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  await tab('사용자');
  await expect(page.getByText('user0@example.com', { exact: true })).toBeVisible();
  await tab('운영');
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(500);
  await scrollDown(page);
  await tab('사용자');
  await expect(page.getByText('user0@example.com', { exact: true })).toHaveCount(1);
  expect(await tops(page)).toEqual([0, 0]);
});

test('admin scroll: a reload does not restore the previous scroll position', async ({ page }) => {
  await open(page, 'admin-reloadtop', true, '/?api=sample/api/v1&view=settings', 0, { more: 'data' });
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(500);
  await scrollDown(page);
  await page.reload();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1500);
  expect(await tops(page)).toEqual([0, 0]);
});

/** 새 댓글 더미 total개. 1번이 가장 새 것이다. */
async function openComments(page: Page, total: number, calls: { list: Record<string, number>[]; set: unknown[]; fail?: boolean }) {
  const hidden = new Set<string>();
  await mock(page, true);
  await page.route('https://mock-admin.supabase.co/rest/v1/rpc/admin_list_comments', async (route) => {
    const body = route.request().postDataJSON() as { p_limit: number; p_offset: number };
    calls.list.push(body);
    const rows = Array.from({ length: Math.max(0, Math.min(body.p_limit, total - body.p_offset)) }, (_, i) => {
      const n = body.p_offset + i + 1;
      return { post_id: `c${n}`, kind: n === 2 ? 'answer' : 'question', body: n === 1 ? '언제 모여요?\n' + '긴 댓글도 모두 보입니다. '.repeat(12) : `댓글 ${n}`,
        notice_title: '로봇 동아리 부원 모집', role: n === 2 ? 'writer' : null, anon_no: n === 2 ? null : n, reports: n === 3 ? 1 : 0, created_at: ago(n * 60_000), hidden_at: hidden.has(`c${n}`) ? ago(1000) : null, total };
    });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rows) });
  });
  await page.route('https://mock-admin.supabase.co/rest/v1/rpc/admin_set_hidden', async (route) => {
    const body = route.request().postDataJSON() as { p_post_id: string; p_hidden: boolean };
    calls.set.push(body);
    if (calls.fail) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' });
    if (body.p_hidden) hidden.add(body.p_post_id); else hidden.delete(body.p_post_id);
    await route.fulfill({ status: 204, body: '' });
  });
  await page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [KEY, JSON.stringify(session('admin-comments'))]);
  await page.goto('/?api=sample/api/v1&view=settings');
  await settled(page);
  await row(page).click();
  await expect(page.getByText('전체 가입')).toBeVisible({ timeout: 15000 });
  expect(calls.list).toEqual([]);                        // 신고 탭을 열기 전에는 읽지 않는다
  await page.getByRole('radio', { name: /^신고/ }).click();
  return page.getByRole('region', { name: '새 댓글' });
}

test('admin comments: recent comments with anonymous labels, hide asks once and can be undone', async ({ page }, info) => {
  const calls = { list: [] as Record<string, number>[], set: [] as unknown[], fail: false };
  const section = await openComments(page, 45, calls);
  await expect(section).toContainText('45개');
  await expect(section).toContainText('댓글 · 로봇 동아리 부원 모집 · 익명 1');
  await expect(section).toContainText('답글 · 로봇 동아리 부원 모집 · 글쓴이');
  await expect(section).toContainText('익명 3 · 3분 전 · 신고 1');
  await noOverflow(page);
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-comments.png`, fullPage: true });
  const first = section.locator('.setting').filter({ hasText: '언제 모여요?' });
  await first.getByRole('button', { name: '숨기기' }).click();
  expect(calls.set).toEqual([]);                         // 한 번 묻는다
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-confirm.png` });
  await first.getByRole('group', { name: '숨기기' }).getByRole('button', { name: '숨기기' }).click();
  await expect(first.getByText('숨김', { exact: true })).toBeVisible();
  await first.getByRole('button', { name: '다시 보이기' }).click();
  await first.getByRole('group', { name: '다시 보이기' }).getByRole('button', { name: '다시 보이기' }).click();
  await expect(first.getByText('숨김', { exact: true })).toHaveCount(0);
  expect(calls.set).toEqual([{ p_kind: 'question', p_post_id: 'c1', p_hidden: true }, { p_kind: 'question', p_post_id: 'c1', p_hidden: false }]);
  calls.fail = true;
  await first.getByRole('button', { name: '숨기기' }).click();
  await first.getByRole('group', { name: '숨기기' }).getByRole('button', { name: '숨기기' }).click();
  await expect(section.getByRole('alert')).toHaveText('바꾸지 못했습니다. 다시 시도해 주세요.');
  await section.getByRole('navigation', { name: '새 댓글 쪽' }).getByRole('button', { name: '다음 쪽' }).click();
  await expect(section.getByText('댓글 21', { exact: true })).toBeVisible();
  expect(calls.list.at(-1)).toEqual({ p_limit: 20, p_offset: 20 });
});

test('admin comments: nothing written yet is said in words and there is no pager', async ({ page }) => {
  const section = await openComments(page, 0, { list: [], set: [] });
  await expect(section).toContainText('아직 댓글이 없습니다');
  await expect(section.getByRole('navigation')).toHaveCount(0);
});


for (const name of ['admin_ops_status', 'admin_ops_more']) {
  test(`admin console: cached refresh failure for ${name} clears the healthy strip until recovery`, async ({ page }) => {
    await open(page, 'admin-refresh-' + name, true);
    let broken = false;
    await page.route('**/rpc/' + name + '*', (route) => {
      if (broken) return route.fulfill({ status: 500, json: { code: 'XX000', message: 'unavailable' } });
      if (name === 'admin_ops_more') return route.fulfill({ json: { database: { bytes: 250, limit_bytes: 500, measured_at: ago(60_000) } } });
      return route.fallback();
    });
    await row(page).click();
    const refresh = page.getByRole('button', { name: '화면 전체 새로고침' });
    const healthy = page.getByText('모두 정상');
    await expect(healthy).toBeVisible();
    await expect(refresh).toBeEnabled();
    broken = true;
    await refresh.click();
    await expect(page.getByText(/새로 받지 못해서/)).toBeVisible({ timeout: 15000 });
    await expect(healthy).toHaveCount(0);
    await expect(page.getByText(/불러오지 못해서 확인하지 못했습니다/)).toBeVisible();
    broken = false;
    await refresh.click();
    await expect(healthy).toBeVisible();
  });
}
