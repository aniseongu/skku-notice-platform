import { Refine, useCustom, useCustomMutation, useList } from '@refinedev/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { BADGE, GHOST_BUTTON, NOTE_TEXT, SETTINGS_INPUT, SKELETON_BAR, SOLID_BUTTON, TEXT_BUTTON } from '../cls';
import { SegmentedChoice } from '../segmented-choice';
import { Confirm } from '../team-section';
import { PAGE_SIZE, adminAuthProvider, adminDataProvider, checkAdmin, type AdminCheck } from './admin-data';
import { Chart } from './admin-chart';
import { ago, bytes, until } from './admin-format';

/* 본 앱 설정 화면과 같은 모양(구역 제목 14px, 휴대폰은 면 카드, PC는 줄 나눔)을 관리자 화면에도 쓴다. */
const SECTION_HEAD = 'mt-[28px] mb-[8px] flex min-h-[28px] items-center justify-between gap-[12px] text-[14px] leading-[20px] font-semibold text-ink-2';
const BOX = 'rounded-lg bg-surface px-[var(--gutter)] min-[720px]:rounded-none min-[720px]:border-t min-[720px]:border-line min-[720px]:bg-transparent min-[720px]:px-0';
const ROW = 'flex flex-col gap-[4px] py-[14px] [&+&]:border-t [&+&]:border-line min-[720px]:flex-row min-[720px]:items-center min-[720px]:gap-[16px]';
const ROW_MAIN = 'min-w-0 flex-1';
const ROW_TITLE = 'm-0 text-[15px] leading-[22px] font-medium text-ink [overflow-wrap:anywhere]';
const ROW_META = 'm-0 text-[13px] leading-[19px] text-ink-2 [overflow-wrap:anywhere]';
const TILE_GRID = 'grid grid-cols-2 gap-[8px] min-[720px]:grid-cols-4 min-[1280px]:grid-cols-6';
const TILE = 'rounded-lg bg-surface px-[16px] py-[14px] min-[720px]:border min-[720px]:border-line';
const TILE_LABEL = 'm-0 text-[13px] leading-[18px] text-ink-2';
const TILE_VALUE = 'm-0 mt-[4px] whitespace-nowrap text-[18px] leading-[24px] font-bold tabular-nums text-ink min-[720px]:text-[22px] min-[720px]:leading-[28px]';
const TONE = { ok: 'text-ink-2', run: 'text-accent', bad: 'text-danger', warn: 'text-soon' } as const;
const DOT = { ok: 'bg-ink-3', run: 'bg-accent', bad: 'bg-danger', warn: 'bg-soon' } as const;
const TILE_GRID_5 = 'grid grid-cols-2 gap-[8px] min-[720px]:grid-cols-3 min-[1280px]:grid-cols-5';
const ROW_STACKED = 'flex flex-col gap-[4px] py-[14px] [&+&]:border-t [&+&]:border-line';

type Tab = 'ops' | 'users' | 'reports' | 'requests';
const TABS: readonly (readonly [Tab, string])[] = [['ops', '운영'], ['users', '사용자'], ['reports', '신고'], ['requests', '요청·문의']];
const tabFromUrl = (): Tab => {
  const value = new URLSearchParams(location.search).get('tab');
  return TABS.some(([tab]) => tab === value) ? value as Tab : 'ops';
};

export function AdminApp({ client }: { client: SupabaseClient | null }) {
  const [check, setCheck] = useState<{ state: AdminCheck | 'loading'; email?: string }>({ state: 'loading' });
  useEffect(() => {
    if (!client) return;
    let alive = true;
    const run = () => { void checkAdmin(client).then((result) => { if (alive) setCheck(result); }); };
    run();
    const { data } = client.auth.onAuthStateChange((event) => { if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') run(); });
    // 로그인 뒤 주소에 남은 ?code=를 지운다(새로고침 때 다시 쓰지 않게).
    const url = new URL(location.href);
    if (url.searchParams.has('code')) { url.searchParams.delete('code'); history.replaceState(null, '', url); }
    return () => { alive = false; data.subscription.unsubscribe(); };
  }, [client]);

  if (!client) return <Gate title="연결 설정이 없어요" note="이 빌드에 Supabase 공개 값이 없어요." />;
  if (check.state === 'loading') return <Gate title="확인하고 있어요" />;
  if (check.state !== 'admin') {
    const signIn = () => { void adminAuthProvider(client).login({}); };
    return check.state === 'signed-out'
      ? <Gate title="관리자 로그인" note="관리자로 등록된 계정만 들어올 수 있어요."><button type="button" className={`${SOLID_BUTTON} w-full`} onClick={signIn}>Google로 계속하기</button></Gate>
      : <Gate title="관리자 계정이 아니에요" note={`${check.email ?? '이 계정'}은 관리자로 등록되어 있지 않아요.`}>
          <button type="button" className={`${GHOST_BUTTON} w-full`} onClick={() => { void client.auth.signOut().then(signIn); }}>다른 계정으로 로그인</button>
        </Gate>;
  }
  return <Refine dataProvider={adminDataProvider(client)} authProvider={adminAuthProvider(client)}
    options={{ disableTelemetry: true, reactQuery: { clientConfig: { defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 30_000 } } } } }}>
    <Shell email={check.email} onLogout={() => { void client.auth.signOut(); }} />
  </Refine>;
}

function Gate({ title, note, children }: { title: string; note?: string; children?: ReactNode }) {
  return <main className="mx-auto grid min-h-dvh w-full max-w-[400px] content-center gap-[12px] px-[24px]">
    <h1 className="m-0 text-[22px] leading-[30px] font-bold">{title}</h1>
    {note ? <p className={NOTE_TEXT}>{note}</p> : null}
    {children ? <div className="mt-[12px]">{children}</div> : null}
  </main>;
}

function Shell({ email, onLogout }: { email?: string; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>(tabFromUrl);
  const pick = (next: Tab) => {
    setTab(next);
    const url = new URL(location.href);
    if (next === 'ops') url.searchParams.delete('tab'); else url.searchParams.set('tab', next);
    history.replaceState(null, '', url);
  };
  return <div className="min-h-dvh pb-[48px]">
    <header className="flex min-h-[64px] items-center justify-between gap-[12px] px-[var(--gutter)] min-[720px]:px-[32px]">
      <h1 className="m-0 text-[20px] leading-[28px] font-bold">성공 관리자</h1>
      <div className="flex min-w-0 items-center gap-[4px]">
        <span className="hidden truncate text-[13px] text-ink-2 min-[720px]:inline">{email}</span>
        <button type="button" className={TEXT_BUTTON} onClick={onLogout}>로그아웃</button>
      </div>
    </header>
    <nav className="px-[var(--gutter)] min-[720px]:px-[32px]" aria-label="관리 메뉴">
      <SegmentedChoice label="관리 메뉴" options={TABS} value={tab} onPick={pick} grid columns={4} touchHeight />
    </nav>
    <main className="px-[var(--gutter)] min-[720px]:px-[32px]">
      {tab === 'ops' ? <OpsPage onOpen={pick} /> : tab === 'users' ? <UsersPage /> : tab === 'reports' ? <ReportsPage /> : <RequestsPage />}
    </main>
  </div>;
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={title}>
    <div className={SECTION_HEAD}><h2 className="m-0 text-[14px] leading-[20px] font-semibold text-ink-2">{title}</h2>{action}</div>
    {children}
  </section>;
}

function Loading() {
  return <div className="grid gap-[10px] py-[16px]" aria-busy="true" aria-label="불러오는 중"><span className={`${SKELETON_BAR} w-[60%]`} /><span className={`${SKELETON_BAR} w-[40%]`} /></div>;
}

function Failed({ onRetry }: { onRetry: () => void }) {
  return <div className="flex flex-wrap items-center gap-[8px] py-[16px]" role="alert"><p className={NOTE_TEXT}>불러오지 못했어요.</p><button type="button" className={TEXT_BUTTON} onClick={onRetry}>다시 시도</button></div>;
}

function Tile({ label, value, tone, sub }: { label: string; value: ReactNode; tone?: keyof typeof TONE; sub?: string }) {
  return <div className={TILE}><p className={TILE_LABEL}>{label}</p><p className={`${TILE_VALUE} ${tone ? TONE[tone] : ''}`}>{value}</p>{sub ? <p className="m-0 mt-[2px] text-[12px] leading-[16px] tabular-nums text-ink-2">{sub}</p> : null}</div>;
}

interface Overview {
  users_total: number; users_new_7d: number; active_1d: number; active_7d: number; active_30d: number; onboarded: number;
  push_users: number; push_devices: number; ai_key_users: number; reported_posts: number; board_requests_open: number; feedback_7d: number;
}
interface UnitStatus {
  active?: string; sub?: string; result?: string; exit_status?: number | null; started_at?: string | null; finished_at?: string | null;
  memory_bytes?: number | null; memory_peak_bytes?: number | null; timer_active?: string; next_run_at?: string | null;
}
interface Ops {
  server: { collected_at: string; snapshot: { memory_kb?: Record<string, number | null>; load?: number[] | null; disk_bytes?: { total: number; free: number }; uptime_seconds?: number; units?: Record<string, UnitStatus> } } | null;
  ocr: { pending: number; failed: number; ready: number; tried_1h: number };
  ai: { judged_1h: number; judged_24h: number; graduation_pending: number; key_errors_24h: number; keys_active: number };
  push: { sent_24h: number; not_sent_24h: number };
  notices: { new_24h: number; total: number };
  stale_sources: { id: string; name: string; last_success_at: string | null }[];
}

const WORKERS: readonly (readonly [string, string])[] = [
  ['crawl', '공지 수집'], ['ocr', '그림 글자 읽기(OCR)'], ['judge', 'AI 판정'], ['push', '알림 보내기'],
  ['canvas', '아이캠퍼스'], ['gcal', '구글 캘린더'], ['indexnow', '검색 엔진 알림'], ['api', 'API 서버'],
];

function OpsPage({ onOpen }: { onOpen: (tab: Tab) => void }) {
  const refresh = { refetchInterval: 60_000 };
  const overview = useCustom<Overview>({ url: 'admin_overview', method: 'post', queryOptions: refresh });
  const ops = useCustom<Ops>({ url: 'admin_ops_status', method: 'post', queryOptions: refresh });
  const o = overview.query.data?.data;
  const s = ops.query.data?.data;
  const refetch = () => { void overview.query.refetch(); void ops.query.refetch(); };
  const busy = overview.query.isFetching || ops.query.isFetching;
  return <>
    <Section title="사용자" action={<button type="button" className={TEXT_BUTTON} disabled={busy} onClick={refetch}>{busy ? '불러오는 중' : '새로고침'}</button>}>
      {overview.query.isError ? <Failed onRetry={refetch} /> : !o ? <Loading /> : <>
        <div className={TILE_GRID}>
          <Tile label="전체 가입" value={o.users_total} />
          <Tile label="24시간 사용" value={o.active_1d} />
          <Tile label="7일 사용" value={o.active_7d} />
          <Tile label="7일 새 가입" value={o.users_new_7d} />
          <Tile label="알림 켠 사람" value={`${o.push_users}`} />
          <Tile label="AI 키 연결" value={o.ai_key_users} />
        </div>
        <p className={`${NOTE_TEXT} mt-[8px]`}>사용은 로그인 상태가 갱신되었거나 로그인한 시각으로 세요. 방문자 수는 Cloudflare Web Analytics에서 봐요.</p>
      </>}
    </Section>
    {o && (o.reported_posts || o.board_requests_open || o.feedback_7d) ? <Section title="확인할 일">
      <div className={BOX}>
        {o.reported_posts ? <LinkRow label={`신고된 글 ${o.reported_posts}개`} onClick={() => onOpen('reports')} /> : null}
        {o.board_requests_open ? <LinkRow label={`처리 전 게시판 요청 ${o.board_requests_open}개`} onClick={() => onOpen('requests')} /> : null}
        {o.feedback_7d ? <LinkRow label={`7일 동안 받은 문의 ${o.feedback_7d}개`} onClick={() => onOpen('requests')} /> : null}
      </div>
    </Section> : null}
    {ops.query.isError ? <Section title="서버"><Failed onRetry={refetch} /></Section> : !s ? <Section title="서버"><Loading /></Section> : <>
      <ServerSection server={s.server} />
      <OpsCharts />
      <Section title="처리 대기">
        <div className={TILE_GRID_5}>
          <Tile label="OCR 대기" value={s.ocr.pending} tone={s.ocr.pending > 20 ? 'warn' : undefined} />
          <Tile label="OCR 실패 누적" value={s.ocr.failed} />
          <Tile label="졸업요건 대기" value={s.ai.graduation_pending} tone={s.ai.graduation_pending > 20 ? 'warn' : undefined} />
          <Tile label="AI 키 오류 24시간" value={`${s.ai.key_errors_24h} / ${s.ai.keys_active}`} tone={s.ai.key_errors_24h ? 'warn' : undefined} />
          <Tile label="알림 못 보냄 24시간" value={s.push.not_sent_24h} tone={s.push.not_sent_24h ? 'warn' : undefined} />
        </div>
      </Section>
      <Section title="수집이 늦은 게시판">
        {s.stale_sources.length === 0 ? <p className={`${NOTE_TEXT} py-[8px]`}>3시간 안에 모두 수집했어요.</p>
          : <div className={BOX}>{s.stale_sources.map((source) => <div key={source.id} className={ROW}>
            <div className={ROW_MAIN}><p className={ROW_TITLE}>{source.name}</p><p className={ROW_META}>{source.id}</p></div>
            <p className={`${ROW_META} ${TONE.warn}`}>{source.last_success_at ? `${ago(source.last_success_at)} 마지막 성공` : '아직 수집 안 함'}</p>
          </div>)}</div>}
      </Section>
    </>}
  </>;
}

function ServerSection({ server }: { server: Ops['server'] }) {
  if (!server) return <Section title="서버"><p className={`${NOTE_TEXT} py-[8px]`}>서버 상태가 아직 안 왔어요. 5분마다 기록해요.</p></Section>;
  const snap = server.snapshot;
  const mem = snap.memory_kb ?? {};
  const memUsed = mem.total != null && mem.available != null ? (mem.total - mem.available) * 1024 : null;
  const swapUsed = mem.swap_total != null && mem.swap_free != null ? (mem.swap_total - mem.swap_free) * 1024 : null;
  const late = Date.now() - new Date(server.collected_at).getTime() > 15 * 60_000;
  const disk = snap.disk_bytes;
  return <>
    <Section title="서버" action={<span className={`text-[13px] font-normal ${late ? TONE.bad : 'text-ink-2'}`}>{late ? `${ago(server.collected_at)} 기록, 기록이 멈췄어요` : `${ago(server.collected_at)} 기록`}</span>}>
      <div className={TILE_GRID_5}>
        <Tile label="메모리" value={memUsed != null && mem.total ? `${Math.round((memUsed / (mem.total * 1024)) * 100)}%` : '–'}
          sub={memUsed != null && mem.total ? `${bytes(memUsed)} / ${bytes(mem.total * 1024)}` : undefined}
          tone={memUsed != null && mem.total && memUsed / (mem.total * 1024) > 0.85 ? 'warn' : undefined} />
        <Tile label="스왑" value={swapUsed != null && mem.swap_total ? `${Math.round((swapUsed / (mem.swap_total * 1024)) * 100)}%` : '–'}
          sub={swapUsed != null && mem.swap_total ? `${bytes(swapUsed)} / ${bytes(mem.swap_total * 1024)}` : undefined}
          tone={swapUsed != null && mem.swap_total && swapUsed / (mem.swap_total * 1024) > 0.5 ? 'warn' : undefined} />
        <Tile label="부하(1분)" value={snap.load ? snap.load[0].toFixed(2) : '–'} sub={snap.load ? `5분 ${snap.load[1].toFixed(2)} · 15분 ${snap.load[2].toFixed(2)}` : undefined} />
        <Tile label="디스크 남음" value={disk ? bytes(disk.free) : '–'} sub={disk ? `전체 ${bytes(disk.total)}` : undefined} />
        <Tile label="켜진 지" value={snap.uptime_seconds != null ? `${Math.floor(snap.uptime_seconds / 86400)}일` : '–'} />
      </div>
    </Section>
    <Workers units={snap.units} />
  </>;
}

type Range = 1 | 6 | 24 | 72;
const RANGES: readonly (readonly [Range, string])[] = [[1, '1시간'], [6, '6시간'], [24, '24시간'], [72, '3일']];
interface Series { hours: number; server: [number, number | null, number | null, number | null][]; hourly: [number, number, number, number, number][] }
const pct = (v: number) => `${Math.round(v)}%`;
const num = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
const load = (v: number) => v.toFixed(2);

type ServerPoint = [number, number | null, number | null, number | null];
const dedupe = (points: ServerPoint[], since: number): ServerPoint[] => {
  const byTime = new Map<number, ServerPoint>();
  for (const p of points) if (p[0] >= since) byTime.set(p[0], p);
  return [...byTime.values()].sort((p, q) => p[0] - q[0]);
};

/** 시간별 그래프는 1분마다, 서버 그래프는 10초마다 새 점을 받아 그 자리에서 움직인다. */
function OpsCharts() {
  const [range, setRange] = useState<Range>(6);
  const [extra, setExtra] = useState<ServerPoint[]>([]);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const series = useCustom<Series>({
    url: 'admin_ops_timeseries', method: 'post', config: { payload: { p_hours: range } },
    queryOptions: { refetchInterval: 60_000, placeholderData: (previous) => previous },
  });
  const data = series.query.data?.data;
  const history = data?.server;
  const server = useMemo(() => dedupe([...(history ?? []), ...extra], now - range * 3600), [history, extra, range, now]);
  const lastAt = server.at(-1)?.[0];
  const recent = useCustom<ServerPoint[]>({
    url: 'admin_server_recent', method: 'post',
    config: { payload: { p_since: new Date((lastAt ?? now - range * 3600) * 1000).toISOString() } },
    queryOptions: { refetchInterval: 10_000, enabled: lastAt != null },
  });
  const fresh = recent.query.data?.data;
  useEffect(() => {
    if (!Array.isArray(fresh) || !fresh.length) return;
    setExtra((previous) => dedupe([...previous, ...fresh], Date.now() / 1000 - 72 * 3600));
  }, [fresh]);
  useEffect(() => { setNow(Date.now() / 1000); }, [fresh, history]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 5000);
    return () => clearInterval(timer);
  }, []);
  const cols = useMemo(() => {
    const hourly = data?.hourly ?? [];
    return {
      sx: server.map((p) => p[0]), mem: server.map((p) => p[1]), swap: server.map((p) => p[2]), load: server.map((p) => p[3]),
      hx: hourly.map((p) => p[0]), judged: hourly.map((p) => p[1]), ocr: hourly.map((p) => p[2]), push: hourly.map((p) => p[3]), notices: hourly.map((p) => p[4]),
    };
  }, [data, server]);
  const liveNow = lastAt != null && now - lastAt < 60;
  const grid = 'grid grid-cols-1 gap-[8px] min-[720px]:grid-cols-2 min-[1280px]:grid-cols-3';
  const status = lastAt == null ? null : liveNow
    ? <span className="inline-flex items-center gap-[6px] text-[13px] font-normal text-ink-2"><span aria-hidden="true" className="size-[8px] rounded-full bg-accent" />실시간</span>
    : <span className="text-[13px] font-normal text-ink-2">멈춤</span>;
  return <>
    <Section title="서버 그래프" action={<span className="inline-flex items-center gap-[10px]">{status}<SegmentedChoice label="그래프 기간" options={RANGES} value={range} onPick={setRange} /></span>}>
      {series.query.isError ? <Failed onRetry={() => { void series.query.refetch(); }} /> : !data ? <Loading /> : <div className={grid}>
        <Chart title="메모리 사용률" kind="line" x={cols.sx} y={cols.mem} max={100} format={pct} />
        <Chart title="스왑 사용률" kind="line" x={cols.sx} y={cols.swap} max={100} format={pct} />
        <Chart title="부하(1분 평균)" kind="line" x={cols.sx} y={cols.load} format={load} />
      </div>}
    </Section>
    <Section title={`시간별 처리량 (최근 ${Math.max(range, 24) === 72 ? '3일' : '24시간'})`}>
      {series.query.isError ? null : !data ? <Loading /> : <div className="grid grid-cols-1 gap-[8px] min-[720px]:grid-cols-2 min-[1280px]:grid-cols-4">
        <Chart title="AI 판정" kind="bars" x={cols.hx} y={cols.judged} format={num} headline="sum" />
        <Chart title="OCR 처리" kind="bars" x={cols.hx} y={cols.ocr} format={num} headline="sum" />
        <Chart title="알림 보냄" kind="bars" x={cols.hx} y={cols.push} format={num} headline="sum" />
        <Chart title="새 공지" kind="bars" x={cols.hx} y={cols.notices} format={num} headline="sum" />
      </div>}
    </Section>
  </>;
}

/** 실패·꺼짐·실행 중인 워커만 위에 보이고, 정상인 워커는 한 줄로 접는다(눌러 펼침). */
function Workers({ units }: { units?: Record<string, UnitStatus> }) {
  const [open, setOpen] = useState(false);
  const rows = WORKERS.map(([key, label]) => ({ key, label, unit: units?.[key], state: units?.[key]?.active ? workerState(units[key]) : { text: '상태 모름', tone: 'warn' as const } }));
  const order = { bad: 0, warn: 1, run: 2, ok: 3 } as const;
  const shown = rows.filter((row) => row.state.tone !== 'ok').sort((a, b) => order[a.state.tone] - order[b.state.tone]);
  const quiet = rows.filter((row) => row.state.tone === 'ok');
  const problems = shown.filter((row) => row.state.tone === 'bad' || row.state.tone === 'warn').length;
  return <Section title={problems ? `워커 · 확인 필요 ${problems}개` : '워커'}>
    <div className={BOX}>
      {shown.map((row) => <WorkerRow key={row.key} label={row.label} unit={row.unit} />)}
      {quiet.length ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-[52px] w-full items-center justify-between gap-[12px] border-0 bg-transparent px-0 text-left text-[15px] text-ink-2 [@media(hover:hover)]:hover:bg-hover active:bg-hover [&:not(:first-child)]:border-t [&:not(:first-child)]:border-line">
        <span className="inline-flex items-center gap-[6px]"><span aria-hidden="true" className={`size-[8px] rounded-full ${DOT.ok}`} />정상 {quiet.length}개{open ? '' : ` · ${quiet.map((row) => row.label).join(', ')}`}</span>
        <span aria-hidden="true" className={`size-[8px] flex-none mr-[4px] border-b-[1.5px] border-r-[1.5px] border-ink-3 ${open ? '[transform:rotate(225deg)]' : '[transform:rotate(45deg)]'}`} />
      </button> : null}
      {open ? quiet.map((row) => <WorkerRow key={row.key} label={row.label} unit={row.unit} />) : null}
    </div>
  </Section>;
}

function workerState(unit: UnitStatus): { text: string; tone: keyof typeof TONE } {
  if (unit.active === 'activating' || (unit.active === 'active' && unit.sub === 'running')) return { text: '실행 중', tone: 'run' };
  if (unit.active === 'failed' || (unit.result && unit.result !== 'success')) return { text: '실패', tone: 'bad' };
  if (unit.timer_active && unit.timer_active !== 'active') return { text: '타이머 꺼짐', tone: 'warn' };
  return { text: unit.active === 'active' ? '켜짐' : '정상', tone: 'ok' };
}

function WorkerRow({ label, unit }: { label: string; unit?: UnitStatus }) {
  if (!unit || !unit.active) return <div className={ROW}><div className={ROW_MAIN}><p className={ROW_TITLE}>{label}</p></div><p className={ROW_META}>상태를 못 읽었어요</p></div>;
  const state = workerState(unit);
  const tint = state.tone === 'bad' ? ' -mx-[var(--gutter)] px-[var(--gutter)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] min-[720px]:mx-0 min-[720px]:rounded-md min-[720px]:px-[12px] font-semibold' : '';
  const meta = [
    unit.finished_at && state.text !== '실행 중' ? `${ago(unit.finished_at)} 끝남` : unit.started_at ? `${ago(unit.started_at)} 시작` : null,
    unit.next_run_at ? `다음 ${until(unit.next_run_at)}` : null,
    unit.memory_bytes ? `메모리 ${bytes(unit.memory_bytes)}` : null,
  ].filter(Boolean).join(' · ');
  return <div className={`${ROW}${tint}`}>
    <div className={ROW_MAIN}><p className={ROW_TITLE}>{label}</p>{meta ? <p className={ROW_META}>{meta}</p> : null}</div>
    <p className={`m-0 inline-flex items-center gap-[6px] text-[14px] font-semibold ${TONE[state.tone]}`}><span aria-hidden="true" className={`size-[8px] rounded-full ${DOT[state.tone]}`} />{state.text}</p>
  </div>;
}

function LinkRow({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="flex min-h-[52px] w-full items-center justify-between gap-[12px] border-0 bg-transparent px-0 text-left text-[15px] font-medium text-ink [@media(hover:hover)]:hover:bg-hover active:bg-hover [&+&]:border-t [&+&]:border-line">
    <span>{label}</span><span aria-hidden="true" className="size-[8px] flex-none mr-[4px] border-t-[1.5px] border-r-[1.5px] border-ink-3 [transform:rotate(45deg)]" />
  </button>;
}

interface UserRow {
  user_id: string; email: string | null; name: string | null; created_at: string; last_sign_in_at: string | null; last_active_at: string | null;
  onboarded: boolean; department: string | null; subscriptions: number; devices: number; saved: number; has_ai_key: boolean;
}

function UsersPage() {
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => { const timer = setTimeout(() => { setQuery(draft.trim()); setPage(1); }, 300); return () => clearTimeout(timer); }, [draft]);
  const list = useList<UserRow>({
    resource: 'users', pagination: { currentPage: page, pageSize: PAGE_SIZE, mode: 'server' },
    filters: [{ field: 'q', operator: 'eq', value: query }],
  });
  const rows = list.query.data?.data ?? [];
  const total = list.query.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return <Section title={list.query.data ? `사용자 ${total}명` : '사용자'}>
    <label className="mb-[8px] block"><span className="visually-hidden">이메일이나 이름으로 찾기</span>
      <input type="search" className={`${SETTINGS_INPUT} w-full`} placeholder="이메일이나 이름으로 찾기" value={draft} onChange={(event) => setDraft(event.target.value)} />
    </label>
    {list.query.isError ? <Failed onRetry={() => { void list.query.refetch(); }} /> : !list.query.data ? <Loading />
      : rows.length === 0 ? <p className={`${NOTE_TEXT} py-[8px]`}>{query ? '찾는 사용자가 없어요.' : '아직 사용자가 없어요.'}</p>
      : <div className={BOX}>{rows.map((user) => <div key={user.user_id} className={ROW_STACKED}>
        <div className={ROW_MAIN}>
          <p className={ROW_TITLE}>{user.name || '이름 없음'} <span className="font-normal text-ink-2">{user.email}</span></p>
          <p className={ROW_META}>{[user.department ?? '전공 미입력', `구독 ${user.subscriptions}`, `기기 ${user.devices}`, `저장 ${user.saved}`].join(' · ')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-[6px]">
          {!user.onboarded ? <span className={`${BADGE} text-soon`}>첫 설정 전</span> : null}
          {user.has_ai_key ? <span className={BADGE}>AI 키</span> : null}
          <span className={ROW_META}>{user.last_active_at ? `${ago(user.last_active_at)} 사용` : '사용 기록 없음'} · {ago(user.created_at)} 가입</span>
        </div>
      </div>)}</div>}
    {pages > 1 ? <div className="mt-[12px] flex items-center justify-between gap-[8px]">
      <button type="button" className={GHOST_BUTTON} disabled={page <= 1} onClick={() => setPage(page - 1)}>이전</button>
      <span className="text-[13px] text-ink-2 tabular-nums">{page} / {pages}</span>
      <button type="button" className={GHOST_BUTTON} disabled={page >= pages} onClick={() => setPage(page + 1)}>다음</button>
    </div> : null}
  </Section>;
}

interface ReportRow { kind: 'question' | 'answer' | 'experience' | 'team'; post_id: string; body: string; notice_title: string | null; reports: number; last_reported_at: string | null; created_at: string; hidden_at: string | null }
const KIND_LABEL: Record<ReportRow['kind'], string> = { question: '질문', answer: '답변', experience: '후기', team: '팀원 모집' };

function ReportsPage() {
  const list = useList<ReportRow>({ resource: 'reports', pagination: { mode: 'off' } });
  const { mutation } = useCustomMutation();
  const [error, setError] = useState('');
  const set = async (row: ReportRow, hidden: boolean) => {
    setError('');
    try {
      await mutation.mutateAsync({ url: 'admin_set_hidden', method: 'post', values: { p_kind: row.kind, p_post_id: row.post_id, p_hidden: hidden } });
    } catch { setError('바꾸지 못했어요. 다시 시도해 주세요.'); }
    void list.query.refetch();
  };
  const rows = list.query.data?.data ?? [];
  return <Section title="신고된 글">
    <p className={`${NOTE_TEXT} mb-[12px]`}>신고 3건이면 저절로 숨겨져요. 다시 보이게 하면 그 글의 신고 기록은 지워져요.</p>
    {error ? <p className={`${NOTE_TEXT} text-danger`} role="alert">{error}</p> : null}
    {list.query.isError ? <Failed onRetry={() => { void list.query.refetch(); }} /> : !list.query.data ? <Loading />
      : rows.length === 0 ? <p className={`${NOTE_TEXT} py-[8px]`}>신고된 글이 없어요.</p>
      : <div className={BOX}>{rows.map((row) => <div key={`${row.kind}-${row.post_id}`} className={`${ROW} min-[720px]:items-start`}>
        <div className={ROW_MAIN}>
          <p className={ROW_META}>{[KIND_LABEL[row.kind], row.notice_title, `신고 ${row.reports}`, row.last_reported_at ? `${ago(row.last_reported_at)} 신고` : null].filter(Boolean).join(' · ')}</p>
          <p className={`${ROW_TITLE} mt-[2px] font-normal whitespace-pre-line`}>{row.body}</p>
        </div>
        <div className="flex flex-wrap items-center gap-[6px] min-[720px]:justify-end">
          {row.hidden_at ? <span className={`${BADGE} text-danger`}>숨김</span> : null}
          {row.hidden_at
            ? <Confirm label="다시 보이기" question="이 글을 다시 보이게 할까요?" danger={false} disabled={mutation.isPending} onConfirm={() => { void set(row, false); }} />
            : <Confirm label="숨기기" question="이 글을 숨길까요?" disabled={mutation.isPending} onConfirm={() => { void set(row, true); }} />}
        </div>
      </div>)}</div>}
  </Section>;
}

interface BoardRequestRow { id: string; name: string; url: string; status: string; source_id: string | null; created_at: string; processed_at: string | null; requester_email: string | null }
interface FeedbackRow { id: string; kind: string; body: string; reply_email: string | null; created_at: string; user_email: string | null }
const REQUEST_STATUS: Record<string, { text: string; tone: keyof typeof TONE }> = {
  pending: { text: '확인 중', tone: 'run' }, review: { text: '직접 확인 필요', tone: 'warn' }, added: { text: '추가됨', tone: 'ok' }, failed: { text: '추가 못 함', tone: 'bad' },
};
const FEEDBACK_KIND: Record<string, string> = { bug: '문제 신고', idea: '제안', question: '질문' };

function RequestsPage() {
  const requests = useList<BoardRequestRow>({ resource: 'board_requests', pagination: { mode: 'off' } });
  const feedback = useList<FeedbackRow>({ resource: 'feedback', pagination: { mode: 'off' } });
  const requestRows = requests.query.data?.data ?? [];
  const feedbackRows = feedback.query.data?.data ?? [];
  return <>
    <Section title="게시판 추가 요청">
      {requests.query.isError ? <Failed onRetry={() => { void requests.query.refetch(); }} /> : !requests.query.data ? <Loading />
        : requestRows.length === 0 ? <p className={`${NOTE_TEXT} py-[8px]`}>받은 요청이 없어요.</p>
        : <div className={BOX}>{requestRows.map((row) => {
          const status = REQUEST_STATUS[row.status] ?? { text: row.status, tone: 'ok' as const };
          return <div key={row.id} className={ROW}>
            <div className={ROW_MAIN}>
              <p className={ROW_TITLE}>{row.name}</p>
              <p className={ROW_META}>{/^https:\/\//i.test(row.url) ? <a href={row.url} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-ink-3 underline underline-offset-[3px]">{row.url}</a> : <span className="break-all">{row.url}</span>}</p>
              <p className={ROW_META}>{[row.requester_email, `${ago(row.created_at)} 요청`, row.source_id].filter(Boolean).join(' · ')}</p>
            </div>
            <p className={`m-0 inline-flex items-center gap-[6px] text-[14px] font-semibold ${TONE[status.tone]}`}><span aria-hidden="true" className={`size-[8px] rounded-full ${DOT[status.tone]}`} />{status.text}</p>
          </div>;
        })}</div>}
    </Section>
    <Section title="문의">
      {feedback.query.isError ? <Failed onRetry={() => { void feedback.query.refetch(); }} /> : !feedback.query.data ? <Loading />
        : feedbackRows.length === 0 ? <p className={`${NOTE_TEXT} py-[8px]`}>받은 문의가 없어요.</p>
        : <div className={BOX}>{feedbackRows.map((row) => <div key={row.id} className={`${ROW} min-[720px]:items-start`}>
          <div className={ROW_MAIN}>
            <p className={ROW_META}>{[FEEDBACK_KIND[row.kind] ?? row.kind, row.user_email, `${ago(row.created_at)}`].filter(Boolean).join(' · ')}</p>
            <p className={`${ROW_TITLE} mt-[2px] font-normal whitespace-pre-line`}>{row.body}</p>
            {row.reply_email ? <p className={`${ROW_META} mt-[2px]`}>답장 받을 주소 {row.reply_email}</p> : null}
          </div>
        </div>)}</div>}
    </Section>
  </>;
}
