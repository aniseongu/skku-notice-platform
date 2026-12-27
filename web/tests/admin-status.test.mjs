import assert from 'node:assert/strict';
import test from 'node:test';
import { dbReading, workerHistory, attention, clubOriginText, failureText, keyErrorTile, stripTarget, stripText, workerState } from '../src/admin/admin-status.ts';

const okOps = (extra = {}) => ({
  server: { collected_at: new Date().toISOString(), snapshot: { memory_kb: { total: 1000, available: 400, swap_total: 1000, swap_free: 900 }, disk_bytes: { total: 100, free: 50 }, units: {} }, ...extra },
  ocr: { pending: 0, failed: 0, failed_permanent: 0, failed_retry: 0, image_only_7d: 0, ready: 0, tried_1h: 0 },
  ai: { judged_1h: 0, judged_24h: 0, graduation_pending: 0, key_errors_24h: 0, keys_active: 1 },
  push: { sent_24h: 0, not_sent_24h: 0 }, notices: { new_24h: 0, total: 0 }, stale_sources: [],
});
const units = Object.fromEntries(['crawl', 'ocr', 'judge', 'push', 'canvas', 'gcal', 'indexnow', 'api'].map((k) => [k, { active: 'inactive', result: 'success', timer_active: 'active' }]));
const healthy = () => { const s = okOps(); s.server.snapshot.units = units; return s; };

test('failure text reads like a sentence and keeps unknown names', () => {
  assert.equal(failureText({ stage: 'candidate_lookup', kind: 'StoreError', sqlstate: '57014' }), '후보 조회 시간 초과(57014)');
  assert.equal(failureText({ stage: 'board_collection', kind: 'FetchError' }), '게시판 수집 불러오기 실패');
  assert.equal(failureText({ stage: 'board_collection', kind: 'BoardFailures' }), '게시판 수집 실패');
  assert.equal(failureText({ stage: 'systemd', kind: 'Timeout' }), '실행 시간 초과');
  assert.equal(failureText({ stage: 'systemd', kind: 'ExitCode' }), '서비스 비정상 종료');
  assert.equal(failureText({ stage: 'new_stage', kind: 'NewKind' }), 'new_stage NewKind');
});

test('every stage the push worker records and every club post origin reads in Korean', () => {
  assert.equal(failureText({ stage: 'canvas_send', kind: 'StoreError' }), '아이캠퍼스 알림 발송 DB 오류');
  assert.equal(failureText({ stage: 'feedback_mail', kind: 'OtherError' }), '문의 메일 알 수 없는 오류');
  for (const origin of ['school_notice', 'linkareer', 'everytime', 'blog', 'share', 'operator', 'submitted']) assert.match(clubOriginText(origin), /^[가-힣 ]+$/);
  assert.equal(clubOriginText('new_origin'), 'new_origin');
});

test('healthy data has nothing to check', () => {
  assert.deepEqual(attention({ reported_posts: 0, board_requests_open: 0, feedback_7d: 0 }, healthy(), {}), []);
});

test('thresholds: memory over 80%, swap over 50%, disk free 10% or less, DB 80% or more', () => {
  const s = healthy();
  s.server.snapshot.memory_kb = { total: 1000, available: 150, swap_total: 1000, swap_free: 400 };
  s.server.snapshot.disk_bytes = { total: 100, free: 10 };
  const labels = attention(undefined, s, { database: { bytes: 400, limit_bytes: 500, measured_at: new Date().toISOString() } }).map((i) => i.label);
  assert.deepEqual(labels, ['메모리 85%', '스왑 60%', '디스크 남음 10%', 'DB 용량 80%']);
  const calm = healthy();
  calm.server.snapshot.memory_kb = { total: 1000, available: 200, swap_total: 1000, swap_free: 500 };
  assert.deepEqual(attention(undefined, calm, {}), []);
});

test('a failure newer than the last success, or a missed run, flags the worker', () => {
  const unit = units.push;
  const now = Date.now();
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(workerState(unit, { last_success_at: ago(3600_000), last_failure: { at: ago(60_000) } }).tone, 'bad');
  assert.equal(workerState(unit, { last_success_at: ago(60_000), last_failure: { at: ago(3600_000) } }).tone, 'ok');
  assert.equal(workerState(unit, { overdue: true }).text, '실행 누락');
  assert.equal(workerState({ active: 'active', sub: 'running' }, { overdue: true }).tone, 'run');
});

test('strip text counts every item and groups many workers', () => {
  const s = healthy(); s.server.snapshot.units = {};
  const items = attention({ reported_posts: 2, board_requests_open: 0, feedback_7d: 1 }, s, {});
  assert.match(stripText(items), /^확인 필요 10건 · 워커 8, 신고 2, 문의 1$/);
  assert.equal(stripText([{ section: 'workers', label: 'OCR 워커', tone: 'bad', worker: true }, { section: 'requests', label: '문의 1', tone: 'warn' }]), '확인 필요 2건 · 워커 1, 문의 1');
});

test('recovered boards are not counted as attention, unrecovered or unknown ones are', () => {
  const boards = [
    { source_id: 'a', failures_24h: 2, recovered: true },
    { source_id: 'b', failures_24h: 1, recovered: false },
    { source_id: 'c', failures_24h: 1 },
  ];
  const items = attention(undefined, undefined, { boards });
  assert.deepEqual(items.map((i) => [i.section, i.label]), [['boards', '게시판 실패 2']]);
  assert.deepEqual(attention(undefined, undefined, { boards: [boards[0]] }), []);
});

test('status call failed but more.workers has a real failure: the failure is still reported, never "all clear"', async () => {
  const { allClear, loadGaps, workerEvidence } = await import('../src/admin/admin-status.ts');
  const more = { workers: { push: { last_failure: { at: '2026-12-06T03:00:00Z', stage: 'candidate_lookup', kind: 'StoreError' }, last_success_at: '2026-12-06T02:00:00Z' }, crawl: { overdue: true } } };
  const items = attention(undefined, undefined, more);
  assert.deepEqual(items.map((item) => [item.section, item.label, item.tone]), [['workers', '수집 워커', 'warn'], ['workers', '알림 워커', 'bad']]);
  assert.equal(workerEvidence({ last_success_at: '2026-12-06T02:00:00Z' }), null);
  assert.equal(workerEvidence(undefined), null);
});

test('not loaded is not normal: any missing data group blocks the "all normal" line', async () => {
  const { allClear, loadGaps } = await import('../src/admin/admin-status.ts');
  assert.equal(allClear([], loadGaps({})), true);
  assert.equal(allClear([], loadGaps({ status: true })), false);
  assert.equal(allClear([], loadGaps({ more: true })), false);
  assert.equal(allClear([], loadGaps({ overview: true })), false);
  assert.deepEqual(loadGaps({ status: true, more: true }), ['서버·워커 상태', '게시판·저장 공간']);
  assert.equal(allClear([{}], []), false);
  // 상태를 못 받고 기록에도 증거가 없으면 항목은 비지만 gaps가 막는다.
  assert.deepEqual(attention(undefined, undefined, { workers: {} }), []);
});

test('keyErrorTile: 분모 없이 개수만, 사용 한도는 보조 글줄(없으면 숨김), 한도는 경고 항목에 안 들어간다', () => {
  assert.deepEqual(keyErrorTile({ key_errors_24h: 3, limited_24h: 2 }), { value: '3개', sub: '사용 한도 2건' });
  assert.deepEqual(keyErrorTile({ key_errors_24h: 0 }), { value: '0개', sub: undefined });
  const s = okOps(); s.ai.limited_24h = 5;
  assert.equal(attention(undefined, s, undefined).some((item) => /한도/.test(item.label)), false);
});

test('strip target prefers an on-page section over report and request tabs', () => {
  assert.equal(stripTarget([{ section: 'reports', label: '신고 1', tone: 'warn' }, { section: 'push', label: '알림 못 보냄 2', tone: 'warn' }]).section, 'push');
  assert.equal(stripTarget([{ section: 'requests', label: '문의 1', tone: 'warn' }]).section, 'requests');
});

import { isLongIdle, LONG_IDLE_DAYS } from '../src/admin/admin-format.ts';
test('isLongIdle: 휴면이 아닌데 21일을 넘게 안 쓴 사람만', () => {
  const day = 86400_000;
  const at = (days) => new Date(Date.now() - days * day).toISOString();
  assert.equal(LONG_IDLE_DAYS, 21);
  assert.equal(isLongIdle({ dormant: false, last_active_at: at(23) }), true);
  assert.equal(isLongIdle({ dormant: true, last_active_at: at(30) }), false);   // 휴면이면 '휴면'만
  assert.equal(isLongIdle({ dormant: false, last_active_at: at(5) }), false);
  assert.equal(isLongIdle({ dormant: false, last_active_at: null }), false);    // 사용 기록 없음은 해당 없음
  assert.equal(isLongIdle({ last_active_at: at(30) }), false);                  // 옛 응답(dormant 없음)
});

test('trafficSummary groups visits by Korean day and compares like with like', async () => {
  const { trafficSummary, changeText } = await import('../src/admin/admin-status.ts');
  const now = Date.UTC(2026, 11, 13, 5, 30) ; // KST 14:30
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
  const rows = [
    [sec('2026-12-12T14:00:00Z'), 4, 9],  // KST 12-12 23:00 (어제)
    [sec('2026-12-12T16:00:00Z'), 3, 5],  // KST 12-13 01:00 (오늘)
    [sec('2026-12-13T04:00:00Z'), 2, 2],  // KST 12-13 13:00 (오늘)
    [sec('2026-12-12T01:00:00Z'), 6, 8],  // KST 12-12 10:00 (어제 같은 시각 전)
    [sec('2026-12-05T00:00:00Z'), 7, 7],  // 직전 7일
    [sec('2026-11-29T06:00:00Z'), 1, 1],  // 직전 7일 맨 앞(기록이 비교 구간 처음부터 있다는 표시)
  ];
  const summary = trafficSummary({
    web_hourly: { data: { rows }, fetched_at: '2026-12-13T05:20:00Z' },
    search_daily: { data: { rows: [['2026-12-10', 1, 10], ['2026-12-11', 2, 20], ['2026-12-12', 9, 90]], first_incomplete_date: '2026-12-12' }, fetched_at: 'x' },
    search_queries: { data: { rows: [['a', 1, 2], ['b', 1, 2], ['c', 1, 2], ['d', 1, 2], ['e', 1, 2], ['f', 1, 2]] }, fetched_at: 'x' },
  }, now);
  assert.equal(summary.today, 5);
  assert.equal(summary.yesterdaySameTime, 6, 'KST yesterday 00:00 through 14:30 only');
  assert.equal(summary.week, 15);
  assert.equal(summary.prevWeek, 8);
  // 기록이 비교 구간보다 늦게 시작했으면 비교하지 않는다(일부만 있는 구간과 비교하면 오해를 준다).
  const short = trafficSummary({ web_hourly: { data: { rows: rows.slice(0, 4) }, fetched_at: 'x' } }, now);
  assert.equal(short.prevWeek, null);
  assert.equal(short.week, 15);
  assert.deepEqual([summary.clicks, summary.impressions, summary.searchThrough], [3, 30, '2026-12-11'], 'incomplete day is left out');
  assert.equal(summary.queries.length, 5);
  assert.deepEqual(trafficSummary(null, now).queries, []);
  assert.equal(trafficSummary({}, now).today, null);
  assert.equal(changeText(15, 7), '▲ 114%');
  assert.equal(changeText(5, 10), '▼ 50%');
  assert.equal(changeText(5, 5), '변화 없음');
  assert.equal(changeText(5, 0), null);
  assert.equal(changeText(null, 5), null);
});

test('신고 검토가 필요한 동아리 글은 신고 탭으로 가는 문제로 센다', () => {
  const s = { ...healthy(), club_reports: { pending: 2, items: [] } };
  const items = attention(undefined, s, {});
  assert.deepEqual(items.map((i) => [i.section, i.label]), [['reports', '동아리 신고 2']]);
});

test('stale capacity and missing measurements cannot count as healthy', () => {
  const now = Date.parse('2026-12-27T10:00:00Z');
  const storage = (bytes, age) => ({ database: { bytes, limit_bytes: 1000, measured_at: new Date(now - age).toISOString() } });
  const warnings = (more) => attention(undefined, undefined, more, now).filter((i) => i.section === 'db').map((i) => i.label);
  assert.deepEqual(warnings(storage(799, 0)), []);
  assert.equal(dbReading(storage(799, 0), now).percent, '79.9%');
  assert.deepEqual(warnings(storage(800, 0)), ['DB 용량 80%']);
  assert.deepEqual(warnings(storage(790, 2 * 3600_000 + 1)), ['DB 측정 지연']);
  assert.deepEqual(warnings({ database: { bytes: 42, limit_bytes: 100 } }), ['DB 측정 시각 없음']);
  assert.deepEqual(warnings({ database: { measured_at: 'invalid' } }), ['DB 측정값 없음']);
  assert.deepEqual(warnings(undefined), []);
});

test('worker history distinguishes service exit from data retrieval and marks old failures', () => {
  const now = Date.parse('2026-12-27T10:00:00Z');
  const ok = new Date(now - 3600_000).toISOString();
  const failure = (minutes) => ({ at: new Date(now - minutes * 60_000).toISOString(), stage: 'systemd', kind: 'ExitCode' });
  const recent = workerHistory({ last_success_at: ok, last_failure: failure(5) }, now, 'canvas');
  assert.match(recent, /마지막 정상 종료/);
  assert.match(recent, /5분 전 실패/);
  assert.doesNotMatch(recent, /마지막 성공|이전 실패/);
  assert.match(workerHistory({ last_success_at: ok, last_failure: failure(120) }, now, 'canvas'), /이전 실패/);
});

test('the always-on API records its start as success, never as a completed job', () => {
  const stamp = '2026-12-24T06:20:00Z';
  const info = { interval_seconds: null, last_run_at: stamp, last_finished_at: stamp, last_success_at: stamp, duration_ms: 0 };
  for (const interval_seconds of [null, undefined, 0]) assert.equal(workerHistory({ ...info, interval_seconds }, Date.now(), 'api'), '');
  const failed = workerHistory({ ...info, last_failure: { at: '2026-12-25T06:20:00Z', stage: 'systemd', kind: 'ExitCode' } }, Date.now(), 'api');
  assert.match(failed, /서비스 비정상 종료/);
  assert.doesNotMatch(failed, /마지막 정상 종료|정상 종료 기록 없음/);
  assert.match(workerHistory({ ...info, interval_seconds: 1800 }, Date.now(), 'canvas'), /마지막 정상 종료/);
});
