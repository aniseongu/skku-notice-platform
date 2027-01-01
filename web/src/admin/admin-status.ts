import { ago } from './admin-format.ts';

/* 운영 탭의 응답 모양, 사람이 읽는 말 표, 이상 판정(상태 띠·구역 배지가 같은 규칙을 쓴다). 화면 코드와 분리해 단위 시험을 할 수 있게 둔다. */
export interface UnitStatus {
  active?: string; sub?: string; result?: string; exit_status?: number | null; started_at?: string | null; finished_at?: string | null;
  memory_bytes?: number | null; memory_peak_bytes?: number | null; timer_active?: string; next_run_at?: string | null;
}
export interface Overview {
  users_total: number; users_new_7d: number; active_1d: number; active_7d: number; active_30d: number; onboarded: number;
  push_users: number; push_devices: number; ai_key_users: number; reported_posts: number; board_requests_open: number; feedback_7d: number;
  /** 반영하지 않은 문의 전체(새 함수에서만 온다). 없으면 feedback_7d를 쓴다. */
  feedback_open?: number;
}
export interface Ops {
  server: { collected_at: string; snapshot: { memory_kb?: Record<string, number | null>; load?: number[] | null; disk_bytes?: { total: number; free: number }; uptime_seconds?: number; units?: Record<string, UnitStatus> } } | null;
  ocr: { pending: number; failed: number; failed_permanent: number; failed_retry: number; image_only_7d: number; ready: number; tried_1h: number };
  ai: { judged_1h: number; judged_24h: number; graduation_pending: number; graduation_dormant?: number; key_errors_24h: number; keys_active: number; limited_24h?: number };
  push: { sent_24h: number; not_sent_24h: number };
  notices: { new_24h: number; total: number };
  stale_sources: { id: string; name: string; last_success_at: string | null }[];
  /** 신고가 쌓여 관리자 검토가 필요한 동아리 글(새 함수에서만 온다). */
  club_reports?: { pending: number; items: { notice_id: string; title: string; reports: number }[] };
}
export interface WorkerFailure { at?: string; stage?: string | null; kind?: string | null; sqlstate?: string | null; duration_ms?: number | null; candidate_ms?: number | null }
export interface WorkerInfo {
  interval_seconds?: number | null; last_run_at?: string | null; last_finished_at?: string | null; duration_ms?: number | null; candidate_ms?: number | null;
  last_success_at?: string | null; last_failure?: WorkerFailure | null; overdue?: boolean | null;
}
export interface More {
  workers?: Record<string, WorkerInfo | undefined>;
  push?: { failed_24h?: number; expired_404_24h?: number; expired_410_24h?: number; expired_404_7d?: number; expired_410_7d?: number };
  /** recovered: 마지막 실패보다 늦은 성공이 있다(새 함수에서만 온다). 없으면 회복 여부를 모르는 것으로 보고 경고로 센다. */
  boards?: { source_id: string; failures_24h: number; last_failure_at?: string | null; last_failure_kind?: string | null; last_success_at?: string | null; recovered?: boolean }[];
  database?: { bytes?: number | null; limit_bytes?: number | null; measured_at?: string | null };
  purge?: { ok?: boolean; deleted?: number; at?: string; kind?: string | null; sqlstate?: string | null } | null;
  ai?: { day_utc?: string; providers?: Record<string, { calls_today?: number; http_429_today?: number; local_cap_blocks_today?: number; keys_at_judge_cap_today?: number } | undefined> };
}

export type Tone = 'ok' | 'run' | 'bad' | 'warn';

/** 서버가 보내는 단계·종류·SQL 코드를 사람이 읽는 말로 바꾼다. 모르는 값은 받은 이름 그대로 둔다. */
const STAGE: Record<string, string> = {
  configuration: '설정 확인', board_collection: '게시판 수집', candidate_lookup: '후보 조회', claim: '발송 대상 확정', notice_delivery: '알림 발송',
  delivery_record: '발송 기록', deferred: '미룬 알림', canvas: '아이캠퍼스', canvas_send: '아이캠퍼스 알림 발송', feedback_mail: '문의 메일', required: '필수 정보 알림', saved_deadline: '마감 알림', feedback: '문의 알림',
  snapshot_collect: '상태 수집', snapshot_save: '상태 저장', systemd: '서비스 실행', sample: '서버 측정',
};
const KIND: Record<string, string> = {
  StoreError: 'DB 오류', StoreTimeout: '시간 초과', StoreTransportError: 'DB 연결 오류', FetchError: '불러오기 실패', BlockedError: '접속 거절', RestingError: '거절 뒤 쉬는 중', ParseError: '해석 실패',
  BoardProbeError: '게시판 확인 실패', ValueError: '값 오류', TypeError: '값 형식 오류', KeyError: '필드 누락', OSError: '시스템 오류',
  YAMLError: '설정 파일 오류', OtherError: '알 수 없는 오류', BoardFailures: '게시판 수집 실패', DeliveryFailed: '전송 실패', Timeout: '실행 시간 초과',
  Killed: '강제 종료', ExitCode: '비정상 종료', UnitFailure: '서비스 실패', SampleMissing: '측정 누락',
};
const SQLSTATE: Record<string, string> = {
  '57014': '시간 초과', '53300': '연결 한도 초과', '40001': '동시 처리 충돌', '40P01': '교착 상태', '55P03': '잠금 대기 초과', '57P01': 'DB 재시작',
  '42501': '권한 없음', '22023': '잘못된 값', '23503': '참조 오류', '23505': '중복', '25006': '읽기 전용', '08000': '연결 끊김', '08003': '연결 끊김', '08006': '연결 끊김',
};
export const kindText = (kind: string | null | undefined) => (kind ? KIND[kind] ?? kind : '');

/** 동아리 모집 글이 들어온 곳(notice_club_meta.origin). */
const CLUB_ORIGIN: Record<string, string> = { school_notice: '학교 공지', linkareer: '링커리어', everytime: '에브리타임', blog: '블로그', share: '공유 링크', operator: '운영진 글', submitted: '직접 올린 글' };
export const clubOriginText = (origin: string | null | undefined) => (origin ? CLUB_ORIGIN[origin] ?? origin : '');

/** 예: 후보 조회 시간 초과(57014). */
export function failureText(failure: WorkerFailure): string {
  const stage = failure.stage ? STAGE[failure.stage] ?? failure.stage : '';
  const reason = failure.sqlstate ? `${SQLSTATE[failure.sqlstate] ?? 'DB 오류'}(${failure.sqlstate})` : kindText(failure.kind);
  if (stage && reason.startsWith(stage + ' ')) return reason;
  if (failure.stage === 'systemd' && !failure.sqlstate) {
    if (failure.kind === 'ExitCode') return '서비스 비정상 종료';
    if (failure.kind === 'Timeout' || failure.kind === 'UnitFailure') return reason;
  }
  return [stage, reason].filter(Boolean).join(' ') || '실패';
}

export function duration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}초`;
}
/** 기록 시각은 한 형식으로 쓴다: "3분 전 기록", 1분 안이면 "방금 기록". */
export const recorded = (iso: string, now = Date.now()) => `${ago(iso, now)} 기록`;

export const WORKERS: readonly (readonly [string, string, string])[] = [
  ['crawl', '공지 수집', '수집'], ['ocr', '그림 글자 읽기(OCR)', 'OCR'], ['judge', 'AI 판정', 'AI 판정'], ['push', '알림 보내기', '알림'],
  ['canvas', '아이캠퍼스', '아이캠퍼스'], ['gcal', '구글 캘린더', '구글 캘린더'], ['indexnow', '검색 엔진 알림', '검색 엔진 알림'], ['api', 'API 서버', 'API'],
];

export const LIMITS = { mem: 0.8, swap: 0.5, diskFree: 0.1, db: 0.8, queue: 20 } as const;

export function workerBase(unit: UnitStatus | undefined): { text: string; tone: Tone } {
  if (!unit?.active) return { text: '상태 모름', tone: 'warn' };
  if (unit.active === 'activating' || (unit.active === 'active' && unit.sub === 'running')) return { text: '실행 중', tone: 'run' };
  if (unit.active === 'failed' || (unit.result && unit.result !== 'success')) return { text: '실패', tone: 'bad' };
  if (unit.timer_active && unit.timer_active !== 'active') return { text: '타이머 꺼짐', tone: 'warn' };
  return { text: unit.active === 'active' ? '켜짐' : '정상', tone: 'ok' };
}
/** 마지막 성공보다 늦은 실패가 있으면 실패, 정해진 주기의 두 배 넘게 안 돌았으면 실행 누락. 실행 중인 워커는 그대로 둔다. */
export function workerState(unit: UnitStatus | undefined, info?: WorkerInfo): { text: string; tone: Tone } {
  const base = workerBase(unit);
  if (base.tone === 'bad' || base.tone === 'run' || !info) return base;
  return workerEvidence(info) ?? base;
}
/** 서버 상태(units)를 못 받았을 때도 기록(more.workers)에 실패나 누락이 있으면 그 증거를 쓴다. 증거가 없으면 null(정상이라는 뜻이 아니다). */
export function workerEvidence(info: WorkerInfo | undefined): { text: string; tone: 'bad' | 'warn' } | null {
  if (!info) return null;
  const failedAt = info.last_failure?.at ? Date.parse(info.last_failure.at) : NaN;
  const okAt = info.last_success_at ? Date.parse(info.last_success_at) : NaN;
  if (Number.isFinite(failedAt) && !(failedAt <= okAt)) return { text: '최근 실행 실패', tone: 'bad' };
  if (info.overdue) return { text: '실행 누락', tone: 'warn' };
  return null;
}

// 워커 이력은 서비스 실행 결과다. 조회 대상이 없어도 정상 종료할 수 있다.
export function workerHistory(info: WorkerInfo | undefined, now: number, worker: string): string {
  if (!info) return '';
  const failure = info.last_failure;
  const previous = failure?.at && info.last_success_at && Date.parse(failure.at) <= Date.parse(info.last_success_at);
  return [
    // 주기가 없는 API 서버는 시작 시각이 성공·종료 시각으로도 기록된다.
    worker === 'api' ? null : info.last_success_at ? `마지막 정상 종료 ${ago(info.last_success_at, now)}` : '정상 종료 기록 없음',
    failure ? `${failure.at ? ago(failure.at, now) + ' ' : ''}${previous ? '이전 실패' : '실패'} · ${failureText(failure)}` : null,
    info.overdue ? '정해진 시간에 실행되지 않았습니다' : null,
  ].filter(Boolean).join('\n');
}

/** 못 받은 데이터 묶음의 이름. 하나라도 있으면 "정상"이라고 말하지 않는다(받은 것만 정상인 것이다). */
export function loadGaps(failed: { overview?: boolean; status?: boolean; more?: boolean; errors?: boolean }): string[] {
  return [failed.status ? '서버·워커 상태' : null, failed.more ? '게시판·저장 공간' : null, failed.overview ? '신고·문의' : null, failed.errors ? '오류 기록' : null].filter((v): v is string => !!v);
}
/** 띠가 "모두 정상"을 말해도 되는지: 확인할 항목이 없고 못 받은 데이터도 없을 때만. */
export const allClear = (items: readonly unknown[], gaps: readonly string[]) => items.length === 0 && gaps.length === 0;

export type SectionKey = 'errors' | 'server' | 'workers' | 'queue' | 'push' | 'stale' | 'boards' | 'db' | 'reports' | 'requests';
export interface Item { section: SectionKey; label: string; tone: 'bad' | 'warn'; worker?: boolean }

export function serverReadings(snap: NonNullable<Ops['server']>['snapshot'] | undefined) {
  const mem = snap?.memory_kb ?? {};
  const memPct = mem.total && mem.available != null ? (mem.total - mem.available) / mem.total : null;
  const swapPct = mem.swap_total && mem.swap_free != null ? (mem.swap_total - mem.swap_free) / mem.swap_total : null;
  const disk = snap?.disk_bytes;
  const diskFree = disk?.total ? disk.free / disk.total : null;
  return { memPct, swapPct, diskFree };
}
export const dbRatio = (more: More | undefined) => {
  const used = more?.database?.bytes; const limit = more?.database?.limit_bytes;
  return used != null && limit ? used / limit : null;
};
// 수집이 끝날 때 한 시간 간격으로 측정한다. 다음 수집까지 여유를 둔다.
export function dbReading(more: More | undefined, now = Date.now()) {
  const ratio = dbRatio(more);
  const measured = more?.database?.measured_at;
  const time = measured ? Date.parse(measured) : NaN;
  const warning = !more?.database ? null : ratio == null ? 'DB 측정값 없음'
    : !Number.isFinite(time) ? 'DB 측정 시각 없음'
    : now - time > 2 * 3600_000 ? 'DB 측정 지연' : null;
  // 한도 아래의 값을 반올림해 80%로 보이지 않게 한다.
  const percent = ratio == null ? '–' : `${Math.floor(ratio * 1000) / 10}%`;
  return { percent, full: ratio != null && ratio >= LIMITS.db, warning,
    measured: measured && Number.isFinite(time) ? `${ago(measured, now)} 측정` : null };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** 이상한 것만 모은다. 구역 배지와 타일 테두리는 같은 기준(LIMITS)을 따로 쓰므로 둘이 어긋나지 않는다. */
/** 오류 기록 한 줄(같은 오류를 합친 값). 메시지·스택은 보내기 전에 개인정보를 가린 값이다. */
export interface ClientError { kind: string; message: string; stack: string | null; route: string | null; version: string | null; ua_family: string | null; count: number; first_seen: string; last_seen: string }
export const ERROR_HOURS = 72;
export const ERROR_KIND_LABEL: Record<string, string> = { error: '오류', rejection: '처리 안 된 실패', react: '화면 오류', handled: '처리한 실패' };

export function attention(o: Overview | undefined, s: Ops | undefined, more: More | undefined, now = Date.now(), errors?: readonly ClientError[]): Item[] {
  const items: Item[] = [];
  if (errors?.length) items.push({ section: 'errors', label: `오류 ${errors.length}종`, tone: 'warn' });
  if (s) {
    const server = s.server;
    const { memPct, swapPct, diskFree } = serverReadings(server?.snapshot);
    if (memPct != null && memPct > LIMITS.mem) items.push({ section: 'server', label: `메모리 ${percent(memPct)}`, tone: 'warn' });
    if (swapPct != null && swapPct > LIMITS.swap) items.push({ section: 'server', label: `스왑 ${percent(swapPct)}`, tone: 'warn' });
    if (diskFree != null && diskFree <= LIMITS.diskFree) items.push({ section: 'server', label: `디스크 남음 ${percent(diskFree)}`, tone: 'warn' });
    if (server && now - Date.parse(server.collected_at) > 15 * 60_000) items.push({ section: 'server', label: '서버 기록 멈춤', tone: 'bad' });
    for (const [key, , short] of WORKERS) {
      const state = workerState(server?.snapshot.units?.[key], more?.workers?.[key]);
      if (state.tone === 'bad' || state.tone === 'warn') items.push({ section: 'workers', label: `${short} 워커`, tone: state.tone, worker: true });
    }
  } else if (more?.workers) {
    // 상태 호출만 실패했어도 기록에 있는 실패·누락은 그대로 알린다.
    for (const [key, , short] of WORKERS) {
      const evidence = workerEvidence(more.workers[key]);
      if (evidence) items.push({ section: 'workers', label: `${short} 워커`, tone: evidence.tone, worker: true });
    }
  }
  if (s) {
    if (s.ocr.pending > LIMITS.queue) items.push({ section: 'queue', label: `OCR 대기 ${s.ocr.pending}`, tone: 'warn' });
    if (s.ocr.failed_retry > 0) items.push({ section: 'queue', label: `OCR 다시 시도 ${s.ocr.failed_retry}`, tone: 'warn' });
    if (s.ai.graduation_pending > LIMITS.queue) items.push({ section: 'queue', label: `졸업요건 대기 ${s.ai.graduation_pending}`, tone: 'warn' });
    if (s.ai.key_errors_24h > 0) items.push({ section: 'queue', label: `AI 키 오류 ${s.ai.key_errors_24h}`, tone: 'warn' });
    if (s.push.not_sent_24h > 0) items.push({ section: 'push', label: `알림 못 보냄 ${s.push.not_sent_24h}`, tone: 'warn' });
    if (s.stale_sources.length) items.push({ section: 'stale', label: `수집 늦은 게시판 ${s.stale_sources.length}`, tone: 'warn' });
  }
  const unrecovered = openBoards(more);
  if (unrecovered.length) items.push({ section: 'boards', label: `게시판 실패 ${unrecovered.length}`, tone: 'warn' });
  const db = dbReading(more, now);
  if (db.full) items.push({ section: 'db', label: `DB 용량 ${db.percent}`, tone: 'warn' });
  if (db.warning) items.push({ section: 'db', label: db.warning, tone: 'warn' });
  if (more?.purge?.ok === false) items.push({ section: 'db', label: '데이터 정리 실패', tone: 'warn' });
  if (s?.club_reports?.pending) items.push({ section: 'reports', label: `동아리 신고 ${s.club_reports.pending}`, tone: 'warn' });
  if (o) {
    if (o.reported_posts) items.push({ section: 'reports', label: `신고 ${o.reported_posts}`, tone: 'warn' });
    if (o.board_requests_open) items.push({ section: 'requests', label: `게시판 요청 ${o.board_requests_open}`, tone: 'warn' });
    const feedback = openFeedback(o);
    if (feedback) items.push({ section: 'requests', label: `문의 ${feedback}`, tone: 'warn' });
  }
  return items;
}

/** 아직 회복하지 않은 실패 게시판만(회복한 일시 실패는 경고로 세지 않는다). */
export const openBoards = (more: More | undefined) => (more?.boards ?? []).filter((board) => !board.recovered);

/** 반영하지 않은 문의 수. 새 함수가 아직 없으면 7일 안 미반영 수를 쓴다. */
export const openFeedback = (o: Overview | undefined): number => o ? (o.feedback_open ?? o.feedback_7d ?? 0) : 0;

/** 가장 급한 항목 하나: 빨강(bad)이 먼저, 같으면 앞에 온 것. 띠의 글과 눌렀을 때 가는 곳이 같다. */
export function urgentItem(items: Item[]): Item | undefined {
  return items.find((item) => item.tone === 'bad') ?? items[0];
}

/** 띠에 보일 글: "확인 필요 N건 · 워커 2, 게시판 실패 1, DB 용량 85%". 워커는 개수로 묶고 나머지는 항목 이름 그대로 풀어 쓴다(맨 위 항목 이름만 말하지 않는다). */
export function stripText(items: Item[]): string {
  if (!items.length) return '';
  const workers = items.filter((item) => item.worker).length;
  const others = items.filter((item) => !item.worker).map((item) => item.label);
  const parts = [workers ? `워커 ${workers}` : null, ...others.slice(0, 5), others.length > 5 ? `외 ${others.length - 5}건` : null].filter(Boolean);
  return `확인 필요 ${items.length}건 · ${parts.join(', ')}`;
}

/** 띠를 눌렀을 때 갈 곳: 같은 화면 안의 구역이 먼저(스크롤 이동만), 신고·문의뿐이면 그 탭. */
export function stripTarget(items: Item[]): Item | undefined {
  return urgentItem(items.filter((item) => item.section !== 'reports' && item.section !== 'requests')) ?? urgentItem(items);
}

/** 'AI 키 오류 24시간' 타일의 값. 오류는 비활성(인증 거부) 키도 세므로 활성 키 수를 분모로 쓰지 않는다.
 *  사용 한도(limited_24h)는 오류가 아니라 정보라 경고 숫자에 넣지 않고 보조 글줄로만 보인다. 필드가 없는 구버전 서버면 그 줄만 숨긴다. */
export function keyErrorTile(ai: Pick<Ops['ai'], 'key_errors_24h' | 'limited_24h'>): { value: string; sub?: string } {
  return { value: `${ai.key_errors_24h}개`, sub: typeof ai.limited_24h === 'number' ? `사용 한도 ${ai.limited_24h}건` : undefined };
}

/* 방문·검색: 서버 워커가 가져와 둔 숫자(admin_traffic). 오늘·날짜 묶음은 한국 시간 기준이다. */
export interface Traffic {
  web_hourly?: { data: { rows: [number, number, number][] }; fetched_at: string };
  search_daily?: { data: { rows: [string, number, number][]; first_incomplete_date: string | null }; fetched_at: string };
  search_queries?: { data: { rows: [string, number, number][] }; fetched_at: string };
}
export interface TrafficSummary {
  today: number | null; yesterdaySameTime: number | null; week: number | null; prevWeek: number | null;
  clicks: number | null; impressions: number | null; searchThrough: string | null;
  queries: [string, number, number][]; webAt: string | null; searchAt: string | null;
}
const KST_SECONDS = 9 * 3600;
const DAY = 86400;

/** 숫자 변화를 "▲ 12%" 같은 글자로. 이전 값이 0이거나 없으면 비교하지 않는다. */
export function changeText(current: number | null, previous: number | null): string | null {
  if (current == null || previous == null || previous <= 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return pct === 0 ? '변화 없음' : `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`;
}

export function trafficSummary(traffic: Traffic | null | undefined, nowMs = Date.now()): TrafficSummary {
  const nowSec = Math.floor(nowMs / 1000);
  const midnight = Math.floor((nowSec + KST_SECONDS) / DAY) * DAY - KST_SECONDS;
  const hours = traffic?.web_hourly?.data.rows;
  // 분석 기록이 비교 구간보다 늦게 시작했으면(사이트 분석을 켠 지 얼마 안 됨) 그 비교는 숨긴다. 일부만 있는 구간과 비교하면 ▲1650%처럼 오해를 준다.
  const first = hours?.length ? Math.min(...hours.map(([t]) => t)) : null;
  const covered = (from: number) => first != null && first <= from + DAY;
  const sum = (from: number, to: number) => (hours ?? []).reduce((total, [t, visits]) => (t >= from && t < to ? total + visits : total), 0);
  const search = traffic?.search_daily?.data;
  const complete = search ? search.rows.filter(([day]) => !search.first_incomplete_date || day < search.first_incomplete_date) : [];
  const last7 = complete.slice(-7);
  return {
    today: hours ? sum(midnight, nowSec + 1) : null,
    yesterdaySameTime: hours && covered(midnight - DAY) ? sum(midnight - DAY, nowSec - DAY + 1) : null,
    week: hours ? sum(nowSec - 7 * DAY, nowSec + 1) : null,
    prevWeek: hours && covered(nowSec - 14 * DAY) ? sum(nowSec - 14 * DAY, nowSec - 7 * DAY) : null,
    clicks: search ? last7.reduce((total, [, clicks]) => total + clicks, 0) : null,
    impressions: search ? last7.reduce((total, [, , impressions]) => total + impressions, 0) : null,
    searchThrough: complete.length ? complete[complete.length - 1][0] : null,
    queries: traffic?.search_queries?.data.rows.slice(0, 5) ?? [],
    webAt: traffic?.web_hourly?.fetched_at ?? null,
    searchAt: traffic?.search_daily?.fetched_at ?? null,
  };
}
