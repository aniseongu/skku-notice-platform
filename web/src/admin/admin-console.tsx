import { Refine, useCustomMutation } from '@refinedev/core';
import { MutationCache, QueryCache, QueryClient, keepPreviousData, useQuery } from '@tanstack/react-query';
import type { SupabaseClient } from '@supabase/supabase-js';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { BADGE, BADGE_COUNT, BADGE_TONE, DEVICE_ACTION, ERROR_TEXT, TOAST_PLACE, TOAST_SHELL, HEADER_ICON_BUTTON, NOTE_TEXT, DANGER_BUTTON, GHOST_BUTTON, SETTINGS_INPUT, SOLID_BUTTON, STATUS_META, STATUS_TONE, TEXT_BUTTON } from '../cls';
import { AdminPending, HEAD_ROW, HEAD_ROW_TITLE, SETTING_ROW_CLASS } from '../platform-settings';
import { MenuSelect } from '../menu-select';
import { Pager } from '../pager';
import { SegmentedChoice } from '../segmented-choice';
import { SwitchRow } from '../ui';
import { Confirm } from '../team-section';
import { PAGE_SIZE, adminDataProvider } from './admin-data';
import { Chart } from './admin-chart';
import { openAdminStore, peekAdminStore } from './admin-cache';
import { clearAdminCache, onAdminCleared } from './admin-cache-clear';
import { createFlow, type Flow } from './admin-flow';
import { StoreContext, useAdminCustom, useAdminList, useAdminUsers, usePrefetchUsers, type UsersOnly } from './admin-hooks';
import { AlertIcon, CheckCircleIcon, FlagIcon, InboxIcon, InfoIcon, MessageIcon, PulseIcon, UsersIcon, WorkerIcon } from './admin-icons';
import { ago, bytes, isLongIdle, until } from './admin-format';
import { monthDay } from '../feedback';
import { contactHref } from '../team';
import { deadlineDate, deadlineIso, REJECT_REASONS, safeInstagramUrl } from '../club-apply';
import { CLUB_KIND_LABEL, REJECT_MAX, clubOpError, type ClubKind } from '../club-directory-model';
import { type Traffic, changeText, clubOriginText, trafficSummary, ERROR_HOURS, ERROR_KIND_LABEL, LIMITS, WORKERS, openBoards, allClear, attention, keyErrorTile, loadGaps, workerEvidence, workerHistory, dbReading, duration, failureText, kindText, openFeedback, recorded, serverReadings, stripTarget, stripText, workerState, type ClientError, type Item, type More, type Ops, type Overview, type SectionKey, type Tone, type UnitStatus, type WorkerInfo } from './admin-status';

/* 본 앱 설정 화면과 같은 모양(구역 제목 14px, 휴대폰은 면 카드, PC는 줄 나눔)을 관리자 화면에도 쓴다. */
/* 본 앱 설정 화면과 같은 부품(구역 제목·줄 묶음·한 줄)을 관리자 화면에도 쓴다. platform-settings가 내보낸 것을 그대로 가져온다. */
/* 운영·사용자·신고·요청 탭 모두 같은 카드 하나(휴대폰은 면, PC는 선 테두리)만 쓴다. 숫자 타일도 같은 카드 모양이다. */
const BOX = 'box rounded-lg bg-surface px-[var(--gutter)] min-[720px]:border min-[720px]:border-line min-[720px]:bg-transparent min-[720px]:px-[16px]';
const ROW = SETTING_ROW_CLASS;
const ROW_MAIN = 'min-w-0';
const ROW_TITLE = 'm-0 text-[15px] leading-[22px] font-medium text-ink [overflow-wrap:anywhere]';
const ROW_META = 'm-0 mt-[2px] text-[14px] leading-[20px] text-ink-2 [overflow-wrap:anywhere]';
/* 줄 오른쪽에 두는 상태·동작은 설정과 같이 넓은 화면에서 오른쪽 끝으로 붙인다. */
const ROW_SIDE = 'min-[1280px]:justify-self-end min-[1280px]:text-right';
/* 숫자 타일 구역은 모두 같은 열 수(휴대폰 2, PC 4)와 같은 타일 모양 하나만 쓴다. 6칸 구역은 PC에서 두 줄이다. */
const TILE_GRID = 'grid grid-cols-2 gap-[8px] min-[720px]:grid-cols-4';
/* 카드 면·모서리는 설정 BOX와 같다: 휴대폰은 면(bg-surface), PC는 면 없이 선(border-line)으로만 나눈다. */
const TILE_BASE = 'rounded-lg bg-surface px-[16px] py-[12px] border min-[720px]:bg-transparent';
const TILE = `${TILE_BASE} border-transparent min-[720px]:border-line`;
const TILE_LABEL = 'm-0 text-[13px] leading-[18px] text-ink-2';
const TILE_VALUE = 'm-0 mt-[4px] whitespace-nowrap text-[18px] leading-[24px] font-bold tabular-nums text-ink min-[720px]:text-[22px] min-[720px]:leading-[28px]';
/* 구역 제목 오른쪽 보조 정보는 모두 같은 작은 회색 글자다. */
const SIDE_INFO = 'text-[13px] leading-[18px] font-normal text-ink-2';
const TONE = { ok: 'text-ink-2', run: 'text-accent', bad: 'text-danger', warn: 'text-soon' } as const;
const DOT = { ok: 'bg-ink-3', run: 'bg-accent', bad: 'bg-danger', warn: 'bg-soon' } as const;
/* 그래프 한 칸(제목 줄 20 + 간격 6 + 그래프 150 + 위아래 여백 22 + PC 테두리 2)의 높이를 로딩 자리와 실제가 같게 쓴다. */
const CHART_BOX = 'min-h-[226px] rounded-lg bg-surface min-[720px]:border min-[720px]:border-line min-[720px]:bg-transparent';
/* 모든 타일에 보조 글줄이 있는 묶음(서버·저장 공간)만 로딩 자리와 실제가 같은 높이로 잡는다. 값만 있는 칸은 낮게 두고, 같은 줄 타일은 격자가 같은 높이로 늘린다. */
// 받는 중 타일 자리와 같은 높이로 비어 있음·실패 안내를 둬서 아래 구역이 밀리지 않게 한다(휴대폰 2줄, PC 1줄).
const TRAFFIC_BODY = 'min-h-[192px] min-[720px]:min-h-[98px]';
const TILE_TALL = '[&>div]:min-h-[92px] min-[720px]:[&>div]:min-h-[98px]';

const FOLDABLE: readonly SectionKey[] = ['errors', 'workers', 'push', 'stale', 'boards'];
type Tab = 'ops' | 'users' | 'reports' | 'requests';
const TABS: readonly (readonly [Tab, string, ReactNode])[] = [['ops', '운영', <PulseIcon />], ['users', '사용자', <UsersIcon />], ['reports', '신고', <FlagIcon />], ['requests', '요청·문의', <MessageIcon />]];
const tabFromUrl = (): Tab => {
  const value = new URLSearchParams(location.search).get('tab');
  return TABS.some(([tab]) => tab === value) ? value as Tab : 'ops';
};

/* 관리자 권한을 열 때마다 다시 확인한다(15초 안에는 같은 결과를 쓴다). 권한이 없다고 나오면 캐시를 쓰지 않고 지운다.
   'error'는 네트워크 오류처럼 알 수 없는 경우라 화면을 닫지 않고 다시 시도하게 한다. */
type Access = 'yes' | 'no' | 'error';
const checks = new Map<string, { at: number; result: Promise<Access> }>();
onAdminCleared((userId) => { checks.delete(userId); });
export function verifyAdmin(client: SupabaseClient, userId: string): Promise<Access> {
  const known = checks.get(userId);
  if (known && Date.now() - known.at < 15_000) return known.result;
  const result = (async (): Promise<Access> => {
    try {
      const { data, error } = await client.rpc('is_admin');
      if (error) return error.code === '42501' ? 'no' : 'error';
      return data === true ? 'yes' : 'no';
    } catch { return 'error'; }
  })();
  checks.set(userId, { at: Date.now(), result });
  void result.then((value) => { if (value !== 'yes') checks.delete(userId); });
  return result;
}
/** 설정 홈에서 쉬는 틈에 권한 확인과 캐시 읽기를 미리 해 둔다. */
export async function warmAdmin(client: SupabaseClient, userId: string): Promise<void> {
  await Promise.all([verifyAdmin(client, userId), openAdminStore(userId)]);
}

const denied = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode === 403;

/** 설정의 하위 쪽 안에서 쓰는 관리자 화면. 제목·뒤로 가기·여백은 설정 틀이 맡는다. 탭은 주소만 바꿔(replaceState) 뒤로 가기 한 번에 설정으로 돌아가게 한다.
    권한을 다시 확인한 뒤에만 기기 캐시를 그리고(확인하는 동안은 자리만), 권한 거부를 받으면 캐시를 지우고 onDenied로 화면을 닫는다.
    상위에서 key={userId}로 계정이 바뀌면 통째로 새로 만든다. */
export default function AdminConsole({ client, userId, onDenied }: { client: SupabaseClient; userId: string; onDenied: () => void }) {
  const dataProvider = useMemo(() => adminDataProvider(client), [client]);
  const [store, setStore] = useState(() => peekAdminStore(userId) ?? null);
  const [access, setAccess] = useState<Access | null>(null);
  const [attempt, setAttempt] = useState(0);
  const deny = useRef<() => void>(() => undefined);
  const queryClient = useMemo(() => {
    const onError = (error: unknown) => { if (denied(error)) deny.current(); };
    return new QueryClient({
      defaultOptions: { queries: { retry: (count, error) => !denied(error) && count < 2, refetchOnWindowFocus: true, staleTime: 30_000 } },
      queryCache: new QueryCache({ onError }), mutationCache: new MutationCache({ onError }),
    });
  }, []);
  deny.current = () => { queryClient.clear(); void clearAdminCache(userId); onDenied(); };
  useEffect(() => {
    let live = true;
    void openAdminStore(userId).then((opened) => { if (live) setStore(opened); });
    return () => { live = false; };
  }, [userId]);
  useEffect(() => {
    let live = true;
    setAccess(null);
    void verifyAdmin(client, userId).then((result) => { if (!live) return; if (result === 'no') deny.current(); else setAccess(result); });
    return () => { live = false; };
  }, [client, userId, attempt]);
  const own = store && store.userId === userId ? store : null;
  const [tab, setTab] = useState<Tab>(tabFromUrl);
  // 관리자는 보던 위치를 잇지 않는다(사용자 요청 2026-12-25): 들어올 때·새로고침·탭 바꿈 모두 맨 위. 휴대폰은 창, PC는 목록 칸이 움직인다.
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    history.scrollRestoration = 'manual';
    return () => { history.scrollRestoration = 'auto'; };
  }, []);
  useLayoutEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    root.current?.closest('.list-pane')?.scrollTo({ top: 0, behavior: 'instant' });
  }, [tab]);
  const pick = (next: Tab) => {
    setTab(next);
    const url = new URL(location.href);
    if (next === 'ops') url.searchParams.delete('tab'); else url.searchParams.set('tab', next);
    history.replaceState(history.state, '', url);
  };
  return <div ref={root} className="settings relative px-[var(--gutter)] pb-[calc(var(--tabbar-h)+32px)] min-[720px]:px-[24px] min-[720px]:pb-[48px]">
    {access === 'error' ? <><Tabs tab={tab} onPick={pick} /><Failed onRetry={() => setAttempt(attempt + 1)} /></>
      : own && access === 'yes' ? <Refine dataProvider={dataProvider} options={{ disableTelemetry: true, reactQuery: { clientConfig: queryClient } }}>
        <StoreContext.Provider value={own}><AdminClient.Provider value={client}><Console tab={tab} onPick={pick} /></AdminClient.Provider></StoreContext.Provider>
      </Refine> : <AdminPending />}
  </div>;
}

/** 탭의 대기 건수 배지는 글자 뒤 칸(SegmentedChoice 네 번째 값)에 두어 낭독이 "요청·문의, 대기 N건" 순서가 된다.
   화면 위치는 감싸는 칸 기준 절대 위치라 폭·높이가 안 바뀐다(탭이 움직이지 않는다): 휴대폰·PC 모두 아이콘+글자 묶음의 오른쪽 위 모서리 바깥이다. 글자·아이콘을 가리지 않는다. */
function Tabs({ tab, onPick, counts, onWarm }: { tab: Tab; onPick: (tab: Tab) => void; counts?: Partial<Record<Tab, number>>; onWarm?: () => void }) {
  const options = TABS.map(([id, text, icon]) => {
    const n = counts?.[id] ?? 0;
    return [id, text, icon, n > 0 ? { label: `대기 ${n}건`, node: <span aria-hidden="true" className={`${BADGE_COUNT} absolute -top-[8px] -right-[18px]`}>{n > 99 ? '99+' : n}</span> } : undefined] as const;
  });
  // 사용자 탭을 누르기 전(마우스 올림·누르기 시작·키보드 포커스)에 첫 쪽을 미리 받아 두면 눌렀을 때 이미 와 있다.
  const warm = (event: { target: EventTarget }) => { if (onWarm && (event.target as HTMLElement).closest?.('[role="radio"]')?.textContent?.startsWith('사용자')) onWarm(); };
  return <nav aria-label="관리 메뉴" className="pt-[8px]" onPointerOver={warm} onPointerDown={warm} onFocus={warm}>
    <SegmentedChoice label="관리 메뉴" options={options} value={tab} onPick={onPick} grid columns={4} touchHeight />
  </nav>;
}

/** 탭 줄과 운영 탭의 숫자 요청은 이 안에서 한 번만 한다. 다른 탭에서는 개요(대기 건수)만 갱신하고 나머지는 쉰다. */
function Console({ tab, onPick }: { tab: Tab; onPick: (tab: Tab) => void }) {
  const ops = tab === 'ops';
  // 무료 DB(버스트 CPU)가 한꺼번에 몰리면 첫 호출이 8초 제한을 넘기므로, 최초·새로고침·자동 갱신(1분)·기간 바꾸기 모두
  // 같은 순서(상태 → 개요 → 게시판·저장 공간 → 그래프·실시간)로 한 줄로 요청한다. 앞 흐름이 끝나기 전의 갱신은 시작하지 않는다.
  // 일시 실패는 조용히 1회 다시 받고(재시도 중에는 오류를 그리지 않는다), 그래도 실패일 때만 오류로 보인다.
  const flow = useMemo(() => createFlow(), []);
  const overview = useAdminCustom<Overview>('admin_overview', { enabled: !ops, retry: 1 });
  const status = useAdminCustom<Ops>('admin_ops_status', { enabled: false, retry: 1 });
  const more = useAdminCustom<More>('admin_ops_more', { enabled: false, retry: 1 });
  const errors = useAdminCustom<ClientError[]>('admin_list_client_errors', { enabled: false, retry: 1, payload: { p_hours: ERROR_HOURS, p_limit: 50 } });
  const traffic = useAdminCustom<Traffic>('admin_traffic', { enabled: false, retry: 1 });
  const charts = useRef<(() => Promise<unknown>) | null>(null);
  const operatorQuery = useOperatorRequests(!ops);
  const clubReportQuery = useClubReports(!ops);
  const clubPendingQuery = usePendingClubPosts(!ops);
  const latest = useRef({ overview, status, more, errors, traffic, operatorQuery, clubReportQuery, clubPendingQuery });
  latest.current = { overview, status, more, errors, traffic, operatorQuery, clubReportQuery, clubPendingQuery };
  const refresh = useCallback(() => flow.cycle([
    () => latest.current.status.query.refetch(),
    () => latest.current.overview.query.refetch(),
    () => latest.current.more.query.refetch(),
    () => latest.current.errors.query.refetch(),
    () => charts.current?.() ?? Promise.resolve(),
    () => latest.current.traffic.query.refetch(),
    () => latest.current.operatorQuery.refetch(),
    () => latest.current.clubReportQuery.refetch(),
    () => latest.current.clubPendingQuery.refetch(),
  ]), [flow]);
  useEffect(() => {
    if (!ops) return;
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 60_000);
    return () => clearInterval(timer);
  }, [ops, refresh]);
  const warmUsers = usePrefetchUsers(PAGE_SIZE);
  const o = overview.query.data?.data;
  const operatorPending = operatorQuery.data?.length ?? 0;
  const counts = { reports: (o?.reported_posts ?? 0) + (clubReportQuery.data?.length ?? 0) + (clubPendingQuery.data?.length ?? 0), requests: (o?.board_requests_open ?? 0) + openFeedback(o) + operatorPending };
  return <>
    <Tabs tab={tab} onPick={onPick} counts={counts} onWarm={warmUsers} />
    <div>
      {tab === 'ops' ? <OpsPage onOpen={onPick} overview={overview.query} ops={status.query} more={more.query} errors={errors.query} traffic={traffic.query} refresh={() => { void refresh(); }} flow={flow} charts={charts} /> : tab === 'users' ? <UsersPage /> : tab === 'reports' ? <ReportsPage pending={clubReportQuery.isPending || clubPendingQuery.isPending} /> : <RequestsPage pending={operatorQuery.isPending} />}
    </div>
  </>;
}

/** flag가 있으면 제목 옆에 "확인 필요" 배지를 단다(색에만 기대지 않게 글자로도 알린다). 경고는 구역 제목 배지 한 번과 문제 값의 글자색뿐이고 테두리·바탕색은 겹쳐 쓰지 않는다. */
function Section({ title, action, children, id, flag }: { title: string; action?: ReactNode; children: ReactNode; id?: SectionKey; flag?: boolean }) {
  return <section aria-label={title} id={id ? `admin-sec-${id}` : undefined} className="scroll-mt-[16px]">
    <div className={HEAD_ROW}><h2 tabIndex={-1} className={`${HEAD_ROW_TITLE} inline-flex items-center gap-[8px] outline-none`}>{title}{flag ? <span className={BADGE_TONE.soon}>확인 필요</span> : null}</h2>{action}</div>
    {children}
  </section>;
}

/* 로딩 자리는 최종 모양과 같은 크기로 미리 잡아 둔다(줄·타일·그래프). 화면이 다 와도 아래 내용이 밀리지 않는다. */
/* 접는 줄(워커 요약·그래프 보기)은 카드 안의 한 줄이다: 카드 안에 또 다른 면을 겹치지 않고, 글은 줄바꿈한다. */
const COLLAPSE_ROW = 'flex w-full min-h-[52px] cursor-pointer items-center justify-between gap-[8px] border-0 bg-transparent px-0 py-[10px] text-left text-[15px] leading-[22px] font-normal text-ink-2 [@media(hover:hover)]:hover:text-ink';
const BAR = 'inline-block h-[14px] rounded-sm bg-line align-middle';
function Loading({ rows = 3 }: { rows?: number }) {
  return <div className={BOX} aria-busy="true" aria-label="불러오는 중">{Array.from({ length: rows }, (_, i) => <div key={i} className={ROW}>
    <div className={ROW_MAIN}><p className={ROW_TITLE}><span className={`${BAR} w-[40%]`} /></p><p className={ROW_META}><span className={`${BAR} w-[65%]`} /></p></div>
  </div>)}</div>;
}
/** 관리자의 "없음" 안내는 모두 이 한 줄 카드다(여러 구역이 한 화면이라 큰 빈 화면은 쓰지 않는다). 로딩 자리(EmptyLoading)와 높이가 같다. */
function Empty({ children }: { children: ReactNode }) {
  return <div className={BOX}><p className="m-0 flex min-h-[56px] items-center gap-[10px] text-[14px] leading-[20px] text-ink-2"><span className="text-ink-3"><InboxIcon /></span><span className="min-w-0 [overflow-wrap:anywhere]">{children}</span></p></div>;
}
/** subs: 실제로는 보조 글줄이 붙는 타일의 순서. 그 칸만 글줄 자리를 같이 잡아 값이 와도 줄 높이가 안 바뀐다. */
function TileSkeleton({ count, grid, minH, subs }: { count: number; grid: string; minH?: string; subs?: readonly number[] }) {
  return <div className={`${grid} ${minH ?? ''}`} aria-busy="true" aria-label="불러오는 중">{Array.from({ length: count }, (_, i) => <div key={i} className={TILE}>
    <p className={TILE_LABEL}><span className={`${BAR} w-[55%]`} /></p><p className={TILE_VALUE}><span className={`${BAR} w-[35%]`} /></p>
    {subs?.includes(i) ? <p className="m-0 mt-[2px] text-[12px] leading-[16px]"><span className={`${BAR} h-[12px] w-[60%]`} /></p> : null}
  </div>)}</div>;
}
function EmptyLoading() {
  return <div className={BOX} aria-busy="true" aria-label="불러오는 중"><div className="flex min-h-[56px] items-center"><span className={`${BAR} w-[40%]`} /></div></div>;
}
function ChartSkeleton({ count, grid }: { count: number; grid: string }) {
  return <div className={grid} aria-busy="true" aria-label="불러오는 중">{Array.from({ length: count }, (_, i) => <div key={i} className={CHART_BOX} />)}</div>;
}

function Failed({ onRetry }: { onRetry: () => void }) {
  return <div className="flex flex-wrap items-center gap-[8px] py-[16px]" role="alert"><p className={NOTE_TEXT}>불러오지 못했습니다.</p><button type="button" className={TEXT_BUTTON} onClick={onRetry}>다시 시도</button></div>;
}

function Tile({ label, value, tone, sub }: { label: string; value: ReactNode; tone?: keyof typeof TONE; sub?: string }) {
  return <div className={TILE}><p className={TILE_LABEL}>{label}</p><p className={`${TILE_VALUE} ${tone ? TONE[tone] : ''}`}>{value}</p>{sub ? <p className="m-0 mt-[2px] text-[12px] leading-[16px] tabular-nums text-ink-2">{sub}</p> : null}</div>;
}

type Query<T> = { isFetchedAfterMount: boolean; error?: unknown; data?: { data: T } | undefined; dataUpdatedAt?: number; isError: boolean; isFetching: boolean; isPending: boolean; refetch: () => Promise<unknown> };

const scrollToSection = (id: SectionKey) => {
  const el = document.getElementById(`admin-sec-${id}`);
  if (!el) return;
  el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  el.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
};

const gapSubject = (gaps: string[]) => gaps.join('·') + (/[태의]$/.test(gaps.at(-1) ?? '') ? '를' : '을');

/** 탭 바로 아래 한 줄: 정상이면 "모두 정상이에요", 이상이면 "확인 필요 N건 · 항목별 건수"(아이콘·글자색). 누르면 첫 문제 구역으로 부드럽게 스크롤하고 그 구역 제목에 포커스를 둔다(화면 전환 없음, 신고·문의뿐이면 그 탭). */
function StatusStrip({ items, gaps, onGo, onRefresh, busy }: { items: Item[]; gaps: string[]; onGo: (item: Item) => void; onRefresh: () => void; busy: boolean }) {
  const worst = items.some((item) => item.tone === 'bad') ? 'bad' : 'warn';
  const shell = 'mt-[12px] flex min-h-[52px] items-center gap-[8px] rounded-lg border border-transparent bg-surface pl-[var(--gutter)] pr-[8px] min-[720px]:border-line min-[720px]:bg-transparent min-[720px]:pl-[16px]';
  const refresh = <button type="button" className={`${TEXT_BUTTON} flex-none`} disabled={busy} aria-busy={busy} onClick={onRefresh} aria-label="화면 전체 새로고침">전체 새로고침</button>;
  if (!items.length && gaps.length) return <div className={shell}>
    <p role="status" className={`m-0 inline-flex min-w-0 flex-1 items-center gap-[8px] text-[15px] font-semibold ${TONE.warn}`}><AlertIcon /><span className="min-w-0 [overflow-wrap:anywhere]">{gapSubject(gaps)} 불러오지 못해서 확인하지 못했습니다</span></p>{refresh}
  </div>;
  if (allClear(items, gaps)) return <div className={shell}>
    <p role="status" className="m-0 inline-flex min-w-0 flex-1 items-center gap-[8px] text-[15px] font-medium text-ink"><span aria-hidden="true" className="inline-flex flex-none text-accent"><CheckCircleIcon /></span>모두 정상</p>{refresh}
  </div>;
  const text = stripText(items);
  return <div className={shell}>
    <button type="button" aria-label={`${text}. 누르면 해당 구역으로 이동합니다`} onClick={() => { const top = stripTarget(items); if (top) onGo(top); }}
      className={`inline-flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-[8px] border-0 bg-transparent p-0 text-left text-[15px] font-semibold ${TONE[worst]}`}>
      <AlertIcon /><span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </button>{refresh}
  </div>;
}

/** 방문·검색(Cloudflare 방문 수, 구글 검색 클릭·노출·검색어). 문제가 있는 구역 아래, 숫자 현황 맨 앞에 둔다. 함수가 아직 없거나 값이 없으면 조용히 접는다. */
function TrafficSection({ query }: { query: Query<Traffic | null> }) {
  const missing = query.isError && /could not find the function|function not found|PGRST202/i.test((query.error as Error | null)?.message ?? '');
  const traffic = query.data?.data ?? undefined;
  if (missing) return null;
  if (query.isError && !traffic) return <Section title="방문·검색"><div className={TRAFFIC_BODY}><Failed onRetry={() => { void query.refetch(); }} /></div></Section>;
  if (!traffic && query.isPending) return <Section title="방문·검색"><TileSkeleton count={4} grid={TILE_GRID} minH={TILE_TALL} /></Section>;
  const t = trafficSummary(traffic);
  if (t.today == null && t.clicks == null) return <Section title="방문·검색"><div className={TRAFFIC_BODY}><Empty>아직 가져온 숫자가 없습니다. 1시간마다 가져옵니다.</Empty></div></Section>;
  const num = (value: number | null) => (value == null ? '–' : value.toLocaleString('ko-KR'));
  const compare = (change: string | null, label: string) => (change ? `${label} ${change}` : undefined);
  const through = t.searchThrough ? `${Number(t.searchThrough.slice(5, 7))}월 ${Number(t.searchThrough.slice(8, 10))}일까지` : undefined;
  return <Section title="방문·검색" action={t.webAt ? <span className={SIDE_INFO}>{ago(t.webAt)} 가져옴</span> : undefined}>
    <div className={`${TILE_GRID} ${TILE_TALL}`}>
      <Tile label="오늘 방문" value={num(t.today)} sub={compare(changeText(t.today, t.yesterdaySameTime), '어제 같은 시각 대비')} />
      <Tile label="최근 7일 방문" value={num(t.week)} sub={compare(changeText(t.week, t.prevWeek), '직전 7일 대비')} />
      <Tile label="검색 클릭 (7일)" value={num(t.clicks)} sub={through} />
      <Tile label="검색 노출 (7일)" value={num(t.impressions)} sub={through} />
    </div>
    {t.queries.length ? <p className={`${NOTE_TEXT} mt-[12px] mb-[4px]`}>많이 들어온 검색어 (28일)</p> : null}
    {t.queries.length ? <div className={BOX}>{t.queries.map(([text, clicks, impressions]) => <div key={text} className={ROW}>
      <div className={ROW_MAIN}><p className={ROW_TITLE}>{text}</p><p className={ROW_META}>클릭 {clicks.toLocaleString('ko-KR')} · 노출 {impressions.toLocaleString('ko-KR')}</p></div>
    </div>)}</div> : null}
  </Section>;
}

function OpsPage({ onOpen, overview, ops, more, errors, traffic, refresh, flow, charts }: { onOpen: (tab: Tab) => void; overview: Query<Overview>; ops: Query<Ops>; more: Query<More>; errors: Query<ClientError[]>; traffic: Query<Traffic | null>; refresh: () => void; flow: Flow; charts: MutableRefObject<(() => Promise<unknown>) | null> }) {
  const o = overview.data?.data;
  const s = ops.data?.data;
  const rawMore = more.data?.data;
  const m: More | undefined = rawMore && typeof rawMore === 'object' && !Array.isArray(rawMore) ? rawMore : undefined;
  // 새 함수가 아직 없거나 오류면 이 부분만 숨기고 나머지는 그대로 둔다. 받는 중에는 자리만 잡는다.
  const moreLoading = !m && !more.isError && more.isPending;
  // 오류 기록 함수가 아직 없으면(DB 적용 전) 이 구역만 조용히 숨긴다. 그 밖의 실패는 구역 안에서 다시 시도하게 한다.
  const errorRows = Array.isArray(errors.data?.data) ? errors.data.data : undefined;
  const errorsMissing = errors.isError && !errorRows && /could not find the function|function not found|PGRST202/i.test((errors.error as Error | null)?.message ?? '');
  const busy = overview.isFetching || ops.isFetching || more.isFetching || errors.isFetching;
  const refetch = refresh;
  const items = attention(o, s, m, Date.now(), errorRows);
  // 받는 중(가려 둔 동안)에는 일부만 온 값으로 '확인 필요' 표시가 DOM에 먼저 생기지 않게, 다 받은 뒤에만 센다.
  const flagged = (key: SectionKey) => ready && items.some((item) => item.section === key);
  const go = (item: Item) => { if (item.section === 'reports') onOpen('reports'); else if (item.section === 'requests') onOpen('requests'); else scrollToSection(item.section); };
  // (admin_ops_more 함수 자체가 아직 없는 경우는 이 기능을 쓰지 않는 상태라 못 받은 것으로 세지 않는다.)
  // 받지 못한 묶음이 하나라도 있으면 "모두 정상"이라고 하지 않는다. 게시판·저장 공간(more)이 올 때까지도 띠는 자리만 둔다.
  const moreMissing = more.isError && !m && /could not find the function|function not found|PGRST202/i.test((more.error as Error | null)?.message ?? '');
  const gaps = loadGaps({ overview: overview.isError, status: ops.isError, more: more.isError && !moreMissing, errors: errors.isError && !errorsMissing });
  const cachedFailures = [overview, ops, more, errors].flatMap((q) => q.isError && q.data?.data && q.dataUpdatedAt ? [q.dataUpdatedAt] : []);
  // 오류 유무는 접을 구역을, 검색어 목록은 서버 구역의 위치를 바꾼다. 캐시만 채워진 상태는
  // 준비 완료로 세지 않는다. 첫 조회가 성공 또는 실패로 끝나면 이후 갱신에서는 본문을 유지한다.
  const ready = [ops, overview, more, errors, traffic].every(query => query.isFetchedAfterMount);
  const [info, setInfo] = useState(false);
  const [folded, setFolded] = useState(false);
  /* 구역 순서: 손볼 문제가 있는 구역이 맨 위(워커·실패 게시판·늦은 게시판·알림·처리 대기·서버·저장 공간 순), 그다음 정상 구역은 숫자 현황(서버·처리 대기·저장 공간)→한 줄 요약(워커·알림·게시판). 받는 중에는 흔들리지 않게 기본 순서로 둔다. */
  const part_server = <Fragment key="server">
    {ops.isError && !s ? <Section title="서버"><Failed onRetry={refetch} /></Section> : <ServerSection server={s ? s.server : undefined} flag={flagged('server')} />}
  </Fragment>;
  const part_errors = <Fragment key="errors">
    {errorsMissing ? null : <ErrorsSection rows={errorRows} failed={errors.isError && !errorRows} onRetry={refetch} flag={flagged('errors')} />}
  </Fragment>;
  const part_workers = <Fragment key="workers">
    <Workers units={s ? s.server?.snapshot.units : undefined} loading={!s && !ops.isError} failed={!s && ops.isError} onRetry={refetch} info={m?.workers} flag={flagged('workers')} />
  </Fragment>;
  const part_queue = <Fragment key="queue">
    <Section id="queue" flag={flagged('queue')} title="처리 대기">
      {ops.isError && !s ? <Failed onRetry={refetch} /> : !s ? <TileSkeleton count={6} grid={TILE_GRID} subs={[1, 3, 5]} /> : <div className={TILE_GRID}>
        <Tile label="OCR 대기" value={s.ocr.pending} tone={s.ocr.pending > LIMITS.queue ? 'warn' : undefined} />
        <Tile label="OCR 건너뜀" value={s.ocr.failed_permanent} sub="허용 안 된 주소·큰 그림·글자 없는 그림" />
        <Tile label="OCR 다시 시도" value={s.ocr.failed_retry} tone={s.ocr.failed_retry > 0 ? 'warn' : undefined} />
        <Tile label="그림만 있는 공고 7일" value={s.ocr.image_only_7d} sub="제목으로 판정했습니다" />
        <Tile label="졸업요건 대기" value={s.ai.graduation_pending} sub={s.ai.graduation_dormant ? `휴면 계정 ${s.ai.graduation_dormant}건 보류` : undefined} tone={s.ai.graduation_pending > LIMITS.queue ? 'warn' : undefined} />
        <Tile label="AI 키 오류 24시간" value={keyErrorTile(s.ai).value} sub={keyErrorTile(s.ai).sub} tone={s.ai.key_errors_24h ? 'warn' : undefined} />
      </div>}
    </Section>
  </Fragment>;
  const part_push = <Fragment key="push">
    <Section id="push" flag={flagged('push')} title="알림 못 보냄 (24시간)">
      {ops.isError && !s ? <Failed onRetry={refetch} /> : !s ? <TileSkeleton count={4} grid={TILE_GRID} subs={[2, 3]} /> : <div className={TILE_GRID}>
        <Tile label="못 보낸 알림" value={s.push.not_sent_24h} tone={s.push.not_sent_24h ? 'warn' : undefined} />
        {m?.push ? <>
          <Tile label="전송 실패" value={m.push.failed_24h ?? 0} />
          <Tile label="기기 만료(404)" value={m.push.expired_404_24h ?? 0} sub={`7일 ${m.push.expired_404_7d ?? 0}`} />
          <Tile label="기기 만료(410)" value={m.push.expired_410_24h ?? 0} sub={`7일 ${m.push.expired_410_7d ?? 0}`} />
        </> : moreLoading ? <><Tile label="전송 실패" value="–" /><Tile label="기기 만료(404)" value="–" sub=" " /><Tile label="기기 만료(410)" value="–" sub=" " /></> : null}
      </div>}
    </Section>
  </Fragment>;
  const part_stale = <Fragment key="stale">
    <Section id="stale" flag={flagged('stale')} title="수집이 늦은 게시판">
      {ops.isError && !s ? <Failed onRetry={refetch} /> : !s ? <Loading rows={1} />
        : s.stale_sources.length === 0 ? <Empty>3시간 안에 모두 수집했습니다.</Empty>
        : <div className={BOX}>{s.stale_sources.map((source) => <div key={source.id} className={ROW}>
          <div className={ROW_MAIN}><p className={ROW_TITLE}>{source.name}</p><p className={ROW_META}>{source.id}</p></div>
          <p className={`${ROW_META} ${ROW_SIDE} ${TONE.warn}`}>{source.last_success_at ? `${ago(source.last_success_at)} 마지막 성공` : '아직 수집 안 함'}</p>
        </div>)}</div>}
    </Section>
  </Fragment>;
  const part_boards = <Fragment key="boards">
    {m ? <Section id="boards" flag={flagged('boards')} title="수집에 실패한 게시판 (24시간)">
      {!m.boards?.length ? <Empty>실패한 게시판이 없습니다.</Empty>
        : <div className={BOX}>{[...m.boards].sort((a, b) => Number(!!a.recovered) - Number(!!b.recovered)).map((board) => <div key={board.source_id} className={ROW}>
          <div className={ROW_MAIN}><p className={ROW_TITLE}>{board.source_id}</p><p className={ROW_META}>{board.recovered
            ? ['회복함', board.last_failure_kind ? kindText(board.last_failure_kind) : null, board.last_failure_at ? `${ago(board.last_failure_at)} 마지막 실패` : null].filter(Boolean).join(' · ')
            : [board.last_failure_kind ? kindText(board.last_failure_kind) : null, board.last_failure_at ? `${ago(board.last_failure_at)} 마지막 실패` : null].filter(Boolean).join(' · ')}</p></div>
          <p className={`${ROW_META} ${ROW_SIDE} ${board.recovered ? '' : TONE.warn}`}>실패 {board.failures_24h}회</p>
        </div>)}</div>}
    </Section> : moreLoading ? <Section title="수집에 실패한 게시판 (24시간)"><Loading rows={1} /></Section> : null}
  </Fragment>;
  const part_db = <Fragment key="db">
    {m ? <StorageSection more={m} flag={flagged('db')} /> : moreLoading ? <Section title="저장 공간·AI 한도"><TileSkeleton count={4} grid={TILE_GRID} minH={TILE_TALL} /></Section> : null}
  </Fragment>;
  const parts: Record<string, ReactNode> = { errors: part_errors, server: part_server, workers: part_workers, queue: part_queue, push: part_push, stale: part_stale, boards: part_boards, db: part_db };
  const hot = new Set(ready ? items.map((item) => item.section) : []);
  // 숫자 현황(서버·처리 대기·저장 공간)은 늘 펼쳐 둔다. 워커·알림·수집 늦음·실패 게시판은 문제가 없으면 접힌 한 줄 카드 하나로 합친다.
  const settled: Record<string, string | null> = {
    errors: errorRows && !errorRows.length ? '오류 0' : null, workers: s ? `워커 ${WORKERS.length}` : null, push: s ? `알림 ${s.push.not_sent_24h}` : null,
    stale: s ? `늦은 게시판 ${s.stale_sources.length}` : null, boards: m ? `실패 게시판 ${openBoards(m).length}` : null,
  };
  const foldKeys = ready ? FOLDABLE.filter((key) => !hot.has(key) && settled[key] !== null) : [];
  const problemOrder: SectionKey[] = ['errors', 'workers', 'boards', 'stale', 'push', 'queue', 'server', 'db'];
  const numberOrder: SectionKey[] = ['server', 'queue', 'db'];
  const shown: SectionKey[] = [...problemOrder.filter((key) => hot.has(key)), ...numberOrder.filter((key) => !hot.has(key)), ...FOLDABLE.filter((key) => !hot.has(key) && !foldKeys.includes(key))];
  const foldText = `${gaps.length ? '기존 기록' : foldKeys.length === FOLDABLE.length ? '이상 없음' : '나머지는 이상 없음'} · ${foldKeys.map((key) => settled[key]).join(', ')}`;
  return <>
    {!ready ? <AdminPending /> : <>
      <StatusStrip items={items} gaps={gaps} onGo={go} onRefresh={refetch} busy={busy} />
      {gaps.length && items.length ? <p role="status" className={`${NOTE_TEXT} mt-[8px]`}>{gapSubject(gaps)} 불러오지 못해서 그 부분은 확인하지 못했습니다.</p> : null}
      {cachedFailures.length ? <p role="status" className={`${NOTE_TEXT} mt-[8px]`}>새로 받지 못해서 {ago(new Date(Math.min(...cachedFailures)).toISOString())} 받은 값을 보여 줍니다.</p> : null}
    </>}
    {/* 그래프 조회는 순차 갱신 흐름에 등록해야 하므로 숨긴 채로 먼저 붙인다. */}
    <div hidden={!ready}>
      {shown.filter((key) => hot.has(key)).map((key) => parts[key])}
      <TrafficSection query={traffic} />
      {shown.filter((key) => !hot.has(key)).map((key) => parts[key])}
      {foldKeys.length ? <Section title="정상 구역"><div className={BOX}>
        <button type="button" aria-expanded={folded} aria-controls="admin-folded" onClick={() => setFolded(!folded)} className={COLLAPSE_ROW}>
          <span className="inline-flex min-w-0 items-start gap-[8px]"><span aria-hidden="true" className="mt-[2px] flex-none text-accent"><CheckCircleIcon /></span><span className="min-w-0 [overflow-wrap:anywhere]">{foldText}</span></span>
          <svg className={`size-[20px] flex-none fill-none stroke-current [stroke-width:2] [stroke-linecap:round] [stroke-linejoin:round] ${folded ? 'rotate-180' : ''}`} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
        </button>
      </div></Section> : null}
      <div id="admin-folded">{folded ? foldKeys.map((key) => parts[key]) : null}</div>
      <Section title="사용자" action={<span className="inline-flex items-center gap-[4px]">
        <a href="https://dash.cloudflare.com/?to=/:account/web-analytics" target="_blank" rel="noopener noreferrer" className={`${TEXT_BUTTON} inline-flex items-center no-underline`}>Cloudflare Web Analytics<span className="visually-hidden"> (새 창으로 열립니다)</span></a>
        <button type="button" aria-label="사용자 숫자 안내" aria-expanded={info} aria-controls="admin-users-note" onClick={() => setInfo(!info)} className={HEADER_ICON_BUTTON}><InfoIcon /></button>
      </span>}>
        {overview.isError && !o ? <Failed onRetry={refetch} /> : !o ? <TileSkeleton count={6} grid={TILE_GRID} /> : <div className={TILE_GRID}>
          <Tile label="전체 가입" value={o.users_total} />
          <Tile label="24시간 사용" value={o.active_1d} />
          <Tile label="7일 사용" value={o.active_7d} />
          <Tile label="7일 새 가입" value={o.users_new_7d} />
          <Tile label="알림 켠 사람" value={`${o.push_users}`} />
          <Tile label="AI 키 연결" value={o.ai_key_users} />
        </div>}
        {info ? <p id="admin-users-note" className={`${NOTE_TEXT} mt-[8px]`}>사용 시각은 이 앱을 열어 로그인이 갱신된 때와 마지막 로그인 중 늦은 때입니다. 방문자 수는 오른쪽 Cloudflare Web Analytics에서 봅니다.</p> : null}
      </Section>
      <OpsCharts flow={flow} chartsRef={charts} />
    </div>
  </>;
}

/** 최근 3일 클라이언트 오류. 줄 = 메시지 한 줄 + 횟수·화면·브라우저·마지막 시각, 눌러 펼치면 스택·버전. rows가 undefined면 받는 중(자리만). */
function ErrorsSection({ rows, failed, onRetry, flag }: { rows: ClientError[] | undefined; failed: boolean; onRetry: () => void; flag: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [showStack, setShowStack] = useState<string | null>(null);
  const title = '오류 기록 (3일)';
  if (failed) return <Section id="errors" title={title}><Failed onRetry={onRetry} /></Section>;
  if (!rows) return <Section title={title}><Loading rows={1} /></Section>;
  if (!rows.length) return <Section id="errors" title={title}><Empty>최근 3일 오류가 없습니다.</Empty></Section>;
  return <Section id="errors" flag={flag} title={title}><div className={BOX}>{rows.map((row) => {
    const key = `${row.kind}|${row.message}|${row.stack?.split('\n')[1] ?? ''}`;
    const expanded = open === key;
    const meta = [`${row.count}회`, ERROR_KIND_LABEL[row.kind] ?? row.kind, row.route, row.ua_family, `${ago(row.last_seen)} 마지막`].filter(Boolean).join(' · ');
    return <div key={key} className={ROW}>
      <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : key)}
        className="m-0 min-h-[44px] w-full min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left">
        <span className={`${ROW_TITLE} ${expanded ? 'block' : 'line-clamp-3'}`}>{row.message}</span>
        <span className={`${ROW_META} block`}>{meta}</span>
      </button>
      {expanded ? <div className={`${ROW_META} min-[1280px]:col-span-full`}>
        <p className="m-0">버전 {row.version ?? '–'} · 처음 {ago(row.first_seen)}</p>
        {row.stack ? <>
          <button type="button" aria-expanded={showStack === key} aria-label="스택 자세히 보기" onClick={() => setShowStack(showStack === key ? null : key)}
            className={`${TEXT_BUTTON} mt-[4px] min-h-[44px]`}>{showStack === key ? '스택 접기' : '스택 자세히'}</button>
          {showStack === key ? <pre className="m-0 max-w-full overflow-x-auto text-[12px] leading-[18px] whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-2">{row.stack}</pre> : null}
        </> : null}
      </div> : null}
    </div>;
  })}</div></Section>;
}

/** server가 undefined면 아직 받는 중, null이면 서버 기록이 없는 것. "켜진 지"는 제목 오른쪽 보조 정보로 둔다(타일 수를 짝수로). */
function ServerSection({ server, flag }: { server: Ops['server'] | undefined; flag: boolean }) {
  if (server === undefined) return <Section title="서버"><TileSkeleton count={4} grid={TILE_GRID} minH={TILE_TALL} /></Section>;
  const snap: NonNullable<Ops['server']>['snapshot'] = server?.snapshot ?? {};
  const mem = snap.memory_kb ?? {};
  const memUsed = mem.total != null && mem.available != null ? (mem.total - mem.available) * 1024 : null;
  const swapUsed = mem.swap_total != null && mem.swap_free != null ? (mem.swap_total - mem.swap_free) * 1024 : null;
  const late = !!server && Date.now() - new Date(server.collected_at).getTime() > 15 * 60_000;
  const disk = snap.disk_bytes;
  const { memPct, swapPct, diskFree } = serverReadings(snap);
  const up = snap.uptime_seconds != null ? ` · 켜진 지 ${Math.floor(snap.uptime_seconds / 86400)}일` : '';
  return <Section id="server" flag={flag} title="서버" action={<span className={`${SIDE_INFO} ${late ? TONE.bad : ''}`}>{!server ? '아직 기록이 없습니다. 1분마다 기록합니다' : late ? `${recorded(server.collected_at)}, 기록이 멈췄습니다${up}` : `${recorded(server.collected_at)}${up}`}</span>}>
    <div className={`${TILE_GRID} ${TILE_TALL}`}>
      <Tile label="메모리" value={memPct != null ? `${Math.round(memPct * 100)}%` : '–'}
        sub={memUsed != null && mem.total ? `${bytes(memUsed)} / ${bytes(mem.total * 1024)}` : undefined}
        tone={memPct != null && memPct > LIMITS.mem ? 'warn' : undefined} />
      <Tile label="스왑" value={swapPct != null ? `${Math.round(swapPct * 100)}%` : '–'}
        sub={swapUsed != null && mem.swap_total ? `${bytes(swapUsed)} / ${bytes(mem.swap_total * 1024)}` : undefined}
        tone={swapPct != null && swapPct > LIMITS.swap ? 'warn' : undefined} />
      <Tile label="부하(1분)" value={snap.load ? snap.load[0].toFixed(2) : '–'} sub={snap.load ? `5분 ${snap.load[1].toFixed(2)} · 15분 ${snap.load[2].toFixed(2)}` : undefined} />
      <Tile label="디스크 남음" value={disk ? bytes(disk.free) : '–'} sub={disk ? `전체 ${bytes(disk.total)}` : undefined} tone={diskFree != null && diskFree <= LIMITS.diskFree ? 'warn' : undefined} />
    </div>
  </Section>;
}

/** DB 크기(무료 500MB 대비), 마지막 정리 결과, AI 업체별 오늘 호출·한도 걸림. */
const AI_NAME: Record<string, string> = { gemini: 'Gemini', groq: 'Groq' };
function StorageSection({ more, flag }: { more: More; flag: boolean }) {
  const db = dbReading(more);
  const bytesUsed = more.database?.bytes;
  const purge = more.purge;
  const providers = Object.entries(more.ai?.providers ?? {});
  return <Section id="db" flag={flag} title="저장 공간·AI 한도">
    <div className={`${TILE_GRID} ${TILE_TALL}`}>
      <Tile label="DB 크기" value={db.percent}
        sub={[bytesUsed != null && more.database?.limit_bytes ? `${bytes(bytesUsed)} / ${bytes(more.database.limit_bytes)}` : null, db.measured, db.warning].filter(Boolean).join(' · ') || '아직 재지 않았습니다'}
        tone={db.full || db.warning ? 'warn' : undefined} />
      <Tile label="마지막 정리" value={!purge ? '–' : purge.ok === false ? '실패' : `${purge.deleted ?? 0}건`}
        sub={!purge ? '아직 기록이 없습니다' : purge.ok === false ? failureText({ kind: purge.kind, sqlstate: purge.sqlstate }) : purge.at ? recorded(purge.at) : undefined}
        tone={purge?.ok === false ? 'warn' : undefined} />
      {providers.map(([id, p]) => <Tile key={id} label={`${AI_NAME[id] ?? id} 오늘 호출`} value={p?.calls_today ?? 0}
        sub={`한도 걸림 ${(p?.local_cap_blocks_today ?? 0) + (p?.keys_at_judge_cap_today ?? 0)} · 429 ${p?.http_429_today ?? 0}`} />)}
    </div>
  </Section>;
}

type Range = 1 | 6 | 24 | 72;
const RANGES: readonly (readonly [Range, string])[] = [[1, '1시간'], [6, '6시간'], [24, '24시간'], [72, '3일']];
interface Series { hours: number; server: [number, number | null, number | null, number | null][]; hourly: [number, number, number, number, number, number?][] }
const pct = (v: number) => `${Math.round(v)}%`;
const num = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
const load = (v: number) => v.toFixed(2);

type ServerPoint = [number, number | null, number | null, number | null];
const dedupe = (points: ServerPoint[], since: number): ServerPoint[] => {
  const byTime = new Map<number, ServerPoint>();
  for (const p of points) if (p[0] >= since) byTime.set(p[0], p);
  return [...byTime.values()].sort((p, q) => p[0] - q[0]);
};

/** 시간별 그래프는 1분마다, 서버 그래프는 1분마다(서버 샘플 간격과 같게) 새 점을 받아 그 자리에서 움직인다. */
function OpsCharts({ flow, chartsRef }: { flow: Flow; chartsRef: MutableRefObject<(() => Promise<unknown>) | null> }) {
  const [range, setRange] = useState<Range>(6);
  const [extra, setExtra] = useState<ServerPoint[]>([]);
  const [now, setNow] = useState(() => Date.now() / 1000);
  // 조회는 모두 위의 한 줄(flow)로만 보낸다: 갱신 한 바퀴의 마지막 단계, 기간을 바꿀 때, 1분마다의 실시간 점. 스스로 시작하지 않는다.
  const series = useAdminCustom<Series>('admin_ops_timeseries', { payload: { p_hours: range }, keepPrevious: true, enabled: false, retry: 1 });
  const data = series.query.data?.data;
  const history = data?.server;
  const server = useMemo(() => dedupe([...(history ?? []), ...extra], now - range * 3600), [history, extra, range, now]);
  const lastAt = server.at(-1)?.[0];
  const recent = useAdminCustom<ServerPoint[]>('admin_server_recent', { payload: { p_since: new Date((lastAt ?? now - range * 3600) * 1000).toISOString() }, enabled: false, retry: 0 });
  const fresh = recent.query.data?.data;
  const latest = useRef({ series, recent, lastAt });
  latest.current = { series, recent, lastAt };
  useEffect(() => {
    chartsRef.current = async () => {
      await latest.current.series.query.refetch();
      if (latest.current.lastAt != null) await latest.current.recent.query.refetch();
    };
    return () => { chartsRef.current = null; };
  }, [chartsRef]);
  const firstRange = useRef(true);
  useEffect(() => {
    if (firstRange.current) { firstRange.current = false; return; }
    void flow.enqueue(() => latest.current.series.query.refetch());
  }, [range, flow]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (flow.busy() || latest.current.lastAt == null || latest.current.recent.query.isFetching) return;
      void flow.enqueue(() => latest.current.recent.query.refetch());
    }, 60_000);
    return () => clearInterval(timer);
  }, [flow]);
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
      hx: hourly.map((p) => p[0]), judged: hourly.map((p) => p[1]), ocr: hourly.map((p) => p[2]), push: hourly.map((p) => p[3]), notices: hourly.map((p) => p[4]), recheck: hourly.map((p) => p[5] ?? 0),
    };
  }, [data, server]);
  const liveNow = lastAt != null && now - lastAt < 60;
  const grid = 'grid grid-cols-1 gap-[8px] min-[720px]:grid-cols-2 min-[1280px]:grid-cols-3';
  const hourlyGrid = 'grid grid-cols-1 gap-[8px] min-[720px]:grid-cols-2 min-[1280px]:grid-cols-5';
  const status = lastAt == null ? null : liveNow
    ? <span className={`inline-flex items-center gap-[6px] ${SIDE_INFO}`}><span aria-hidden="true" className="size-[8px] rounded-full bg-accent" />실시간</span>
    : <span className={SIDE_INFO}>멈춤</span>;
  return <>
    <Section title="서버 그래프" action={<span className="inline-flex items-center gap-[10px]">{status}<SegmentedChoice label="그래프 기간" options={RANGES} value={range} onPick={setRange} /></span>}>
      {series.query.isError && !data ? <Failed onRetry={() => { void series.query.refetch(); }} /> : !data ? <ChartSkeleton count={3} grid={grid} /> : <div className={grid}>
        <Chart title="메모리 사용률" kind="line" x={cols.sx} y={cols.mem} max={100} format={pct} />
        <Chart title="스왑 사용률" kind="line" x={cols.sx} y={cols.swap} max={100} format={pct} />
        <Chart title="부하(1분 평균)" kind="line" x={cols.sx} y={cols.load} format={load} />
      </div>}
    </Section>
    <Section title={`시간별 처리량 (최근 ${Math.max(range, 24) === 72 ? '3일' : '24시간'})`}>
      {series.query.isError && !data ? null : !data ? <ChartSkeleton count={5} grid={hourlyGrid} /> : <div className={hourlyGrid}>
        <Chart title="AI 판정" kind="bars" x={cols.hx} y={cols.judged} format={num} headline="sum" />
        <Chart title="OCR 처리" kind="bars" x={cols.hx} y={cols.ocr} format={num} headline="sum" />
        <Chart title="OCR 재확인" kind="bars" x={cols.hx} y={cols.recheck} format={num} headline="sum" />
        <Chart title="알림 보냄" kind="bars" x={cols.hx} y={cols.push} format={num} headline="sum" />
        <Chart title="새 공지" kind="bars" x={cols.hx} y={cols.notices} format={num} headline="sum" />
      </div>}
    </Section>
  </>;
}

/** 워커는 한 줄 요약(높이 고정)으로 두고, 눌러서 전체 줄을 펼친다. 실패가 늘어도 아래 구역이 밀리지 않고, 확인할 워커는 요약에 이름이 나온다. */
function Workers({ units, loading, failed, onRetry, info, flag }: { units?: Record<string, UnitStatus>; loading?: boolean; failed?: boolean; onRetry?: () => void; info?: Record<string, WorkerInfo | undefined>; flag: boolean }) {
  const [open, setOpen] = useState(false);
  if (loading) return <Section title="워커"><div className={BOX} aria-busy="true" aria-label="불러오는 중"><div className="flex min-h-[52px] items-center"><span className={`${BAR} w-[55%]`} /></div></div></Section>;
  // 상태를 못 받았으면 워커를 하나씩 '상태 모름'으로 세지 않고 불러오지 못했다고만 알린다(서버 구역에도 같은 안내가 있다).
  if (failed) {
    // 상태는 못 받았어도 기록(more.workers)에 실패·누락이 있으면 그 증거는 그대로 보여 준다.
    const evidence = WORKERS.map(([key, label]) => ({ key, label, info: info?.[key], state: workerEvidence(info?.[key]) })).filter((row) => row.state);
    return <Section id="workers" flag={flag} title="워커"><Failed onRetry={onRetry ?? (() => undefined)} />
      {evidence.length ? <div className={BOX}>{evidence.map((row) => <WorkerRow key={row.key} worker={row.key} label={row.label} unit={undefined} info={row.info} state={row.state!} />)}</div> : null}
    </Section>;
  }
  const rows = WORKERS.map(([key, label]) => ({ key, label, unit: units?.[key], info: info?.[key], state: workerState(units?.[key], info?.[key]) }));
  const order = { bad: 0, warn: 1, run: 2, ok: 3 } as const;
  const sorted = [...rows].sort((a, b) => order[a.state.tone] - order[b.state.tone]);
  const problems = rows.filter((row) => row.state.tone === 'bad' || row.state.tone === 'warn');
  const running = rows.filter((row) => row.state.tone === 'run');
  const worst = problems.some((row) => row.state.tone === 'bad') ? 'bad' : problems.length ? 'warn' : running.length ? 'run' : 'ok';
  const names = (list: typeof rows) => list.map((row) => row.label).join(', ');
  const summary = problems.length ? `확인 필요 ${problems.length}개 · ${names(problems)}` : running.length ? `정상 · ${names(running)} 실행 중` : `모두 정상 · ${rows.length}개`;
  return <Section id="workers" flag={flag} title="워커">
    <div className={BOX}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={COLLAPSE_ROW}>
        <span className={`inline-flex min-w-0 items-start gap-[8px] ${worst === 'bad' || worst === 'warn' ? 'font-semibold' : ''}`}><span aria-hidden="true" className={`mt-[7px] size-[8px] flex-none rounded-full ${DOT[worst]}`} /><span className="min-w-0 [overflow-wrap:anywhere]">{summary}</span></span>
        <svg className={`size-[20px] flex-none fill-none stroke-current [stroke-width:2] [stroke-linecap:round] [stroke-linejoin:round] ${open ? 'rotate-180' : ''}`} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open ? sorted.map((row) => <WorkerRow key={row.key} worker={row.key} label={row.label} unit={row.unit} info={row.info} state={row.state} />) : null}
    </div>
  </Section>;
}


function WorkerRow({ worker, label, unit, info, state }: { worker: string; label: string; unit?: UnitStatus; info?: WorkerInfo; state: { text: string; tone: Tone } }) {
  const history = workerHistory(info, Date.now(), worker);
  if (!unit || !unit.active) {
    const bad = info && (state.tone === 'bad' || state.tone === 'warn');
    return <div className={`${ROW}`}><div className={ROW_MAIN}><p className={ROW_TITLE}>{label}</p>{bad && history ? <p className={`${ROW_META} whitespace-pre-line`}>{history}</p> : null}</div>
      <p className={`${ROW_META} ${ROW_SIDE} ${bad ? TONE[state.tone] : ''}`}>{bad ? `${state.text} · 상태는 못 읽었습니다` : '상태를 못 읽었습니다'}</p></div>;
  }
  const meta = [
    unit.finished_at && state.text !== '실행 중' ? `${ago(unit.finished_at)} 끝남` : unit.started_at ? `${ago(unit.started_at)} 시작` : null,
    unit.next_run_at ? `다음 ${until(unit.next_run_at)}` : null,
    unit.memory_bytes ? `메모리 ${bytes(unit.memory_bytes)}` : null,
    info?.duration_ms != null && worker !== 'api' ? `걸린 시간 ${duration(info.duration_ms)}` : null,
    info?.candidate_ms != null ? `후보 조회 ${duration(info.candidate_ms)}` : null,
  ].filter(Boolean).join(' · ');
  return <div className={ROW}>
    <div className={`${ROW_MAIN} col-span-full max-[720px]:pr-[8px] min-[920px]:grid min-[920px]:grid-cols-[220px_minmax(0,1fr)] min-[920px]:gap-x-[16px]`}>
      <div className="flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] min-[720px]:justify-start min-[920px]:row-span-2 min-[920px]:self-start">
        <p className={ROW_TITLE}>{label}</p>
        <p className={`m-0 inline-flex items-center gap-[6px] text-[14px] font-semibold ${TONE[state.tone]}`}><span aria-hidden="true" className={`size-[8px] rounded-full ${DOT[state.tone]}`} />{state.text}</p>
      </div>
      {meta ? <p className={ROW_META}>{meta}</p> : null}
      {history ? <p className={`${ROW_META} whitespace-pre-line`}>{history}</p> : null}
    </div>
  </div>;
}

interface UserRow {
  user_id: string; email: string | null; name: string | null; created_at: string; last_sign_in_at: string | null; last_active_at: string | null;
  onboarded: boolean; department: string | null; /** 복수전공 학과(없으면 빈 배열, 옛 응답엔 없다). */ double_majors?: string[]; subscriptions: number; devices: number; saved: number; ai_providers: string[]; ai_key_error: boolean;
  /** 아래 두 칸은 서버가 새 함수일 때만 온다. 없으면(옛 응답) 표시하지 않는다. */
  dormant?: boolean; sanction?: { hidden_posts?: number; reports_received?: number; blocked_by_users?: number };
}
const USER_FILTERS: readonly (readonly [UsersOnly, string])[] = [['all', '전체'], ['dormant', '휴면'], ['sanctioned', '제재']];
const USER_EMPTY: Record<UsersOnly, string> = { all: '아직 사용자가 없습니다', dormant: '휴면 사용자가 없습니다', sanctioned: '제재받은 사용자가 없습니다' };
/** 제재 숫자만 한 줄로(신고로 숨긴 글·받은 신고·차단된 횟수). 차단한 사람이 누구인지는 서버가 주지 않고 화면에도 없다. */
function sanctionText(user: UserRow): string | null {
  const s = user.sanction;
  if (!s) return null;
  return [s.hidden_posts ? `신고로 숨김 ${s.hidden_posts}` : null, s.reports_received ? `신고 ${s.reports_received}` : null, s.blocked_by_users ? `차단됨 ${s.blocked_by_users}` : null].filter(Boolean).join(' · ') || null;
}

const AI_PROVIDER_NAME: Record<string, string> = { gemini: 'Gemini', groq: 'Groq' };

/** 한 번 화면을 그린 뒤에는 개별 동작이나 자동 갱신이 전체 화면을 가리지 않는다. */
function useInitialPending(pending: boolean): boolean {
  const settled = useRef(false);
  if (!pending) settled.current = true;
  return !settled.current;
}

function UsersPage() {
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState<UsersOnly>('all');
  const [page, setPage] = useState(1);
  // 검색어가 실제로 바뀔 때만 첫 쪽으로 간다(화면을 연 직후 넘긴 쪽을 타이머가 되돌리지 않게).
  useEffect(() => {
    if (draft.trim() === query) return undefined;
    const timer = setTimeout(() => { setQuery(draft.trim()); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [draft, query]);
  const pick = (next: UsersOnly) => { setOnly(next); setPage(1); };
  const list = useAdminUsers(only, query, page, PAGE_SIZE);
  const rows = (list.data?.data ?? []) as unknown as UserRow[];
  const total = list.data?.total ?? 0;
  // 다른 쪽을 받지 못해도 쪽 넘김은 남아 되돌아갈 수 있게, 같은 조건에서 마지막으로 받은 쪽 수를 기억한다.
  const known = useRef({ key: '', pages: 1 });
  const key = `${only}|${query}`;
  if (list.data && !list.isPlaceholderData) known.current = { key, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
  const pages = known.current.key === key || list.isPlaceholderData ? known.current.pages : 1;
  // 넘긴 뒤 새 쪽(또는 실패 안내)이 그려지면 목록 처음을 보여 준다. 받는 동안에는 화면을 움직이지 않는다.
  const listTop = useRef<HTMLDivElement>(null);
  const turned = useRef(false);
  const turn = (next: number) => { turned.current = true; setPage(next); };
  useEffect(() => {
    if (!turned.current || list.isPlaceholderData || !(list.data || list.isError)) return;
    turned.current = false;
    listTop.current?.scrollIntoView({ block: 'start' });
  }, [page, list.data, list.isError, list.isPlaceholderData]);
  // 보는 사이 사용자가 줄어 빈 쪽이 되면 첫 쪽으로 돌아간다.
  const gone = page > 1 && !!list.data && !list.isPlaceholderData && rows.length === 0;
  useEffect(() => { if (gone) setPage(1); }, [gone]);
  if (useInitialPending(list.isPending)) return <AdminPending />;
  return <Section title={list.data ? `사용자 ${total}명` : '사용자'}>
    <label className="mb-[8px] block"><span className="visually-hidden">이메일이나 이름으로 찾기</span>
      <input type="search" className={`${SETTINGS_INPUT} w-full`} placeholder="이메일이나 이름으로 찾기" value={draft} onChange={(event) => setDraft(event.target.value)} />
    </label>
    <div className="mb-[8px]"><SegmentedChoice label="사용자 거르기" options={USER_FILTERS} value={only} onPick={pick} grid columns={3} touchHeight /></div>
    <div ref={listTop} className="scroll-mt-[72px]">
    {list.isError && !list.data ? <Failed onRetry={() => { void list.refetch(); }} /> : !list.data ? <Loading rows={6} />
      : rows.length === 0 ? <Empty>{query ? '찾는 사용자가 없습니다. 다른 이메일이나 이름으로 찾아보세요' : USER_EMPTY[only]}</Empty>
      : <div className={BOX}>{rows.map((user) => { const longIdle = isLongIdle(user); return <div key={user.user_id} className={`${ROW} min-[1280px]:grid-cols-1!`}>
        <div className={`${ROW_MAIN} flex flex-col gap-[4px]`}>
          <p className={ROW_TITLE}>{user.name || '이름 없음'} <span className="font-normal text-ink-2">{user.email}</span></p>
          <p className={`${ROW_META} mt-0`}>{[user.department ?? '전공 미입력', ...(user.double_majors?.length ? [`복수전공 ${user.double_majors.join(', ')}`] : []), `구독 ${user.subscriptions}`, `기기 ${user.devices}`, `저장 ${user.saved}`].join(' · ')}</p>
        {!user.onboarded || user.ai_providers?.length || user.ai_key_error || user.dormant || longIdle || sanctionText(user) ? <div className="flex flex-wrap items-center gap-[6px]">
          {user.dormant ? <span className={BADGE_TONE.soon}>휴면</span> : longIdle ? <span className={BADGE}>오래 안 씀</span> : null}
          {sanctionText(user) ? <span className={BADGE_TONE.danger}>제재</span> : null}
          {!user.onboarded ? <span className={BADGE_TONE.soon}>첫 설정 전</span> : null}
          {user.ai_key_error ? <span className={`${BADGE_TONE.danger} inline-flex items-center gap-[4px]`}><span aria-hidden="true" className="size-[6px] rounded-full bg-danger" />키 오류</span> : null}
          {user.ai_providers?.map((id) => <span key={id} className={BADGE}>{AI_PROVIDER_NAME[id] ?? id}</span>)}
        </div> : null}
        {sanctionText(user) ? <p className={`${ROW_META} mt-0`}>{sanctionText(user)}</p> : null}
        <p className={`${ROW_META} mt-0`}>{[user.ai_providers?.length ? null : 'AI 키 없음', user.last_active_at ? `${ago(user.last_active_at)} 사용` : '사용 기록 없음', `${ago(user.created_at)} 가입`].filter(Boolean).join(' · ')}</p>
        </div>
      </div>; })}</div>}
    </div>
    <Pager label="사용자 목록 쪽" page={page} pages={pages} busy={list.isPlaceholderData} onPage={turn} />
  </Section>;
}

interface ReportRow { kind: 'question' | 'answer' | 'experience' | 'team'; post_id: string; body: string; notice_title: string | null; reports: number; last_reported_at: string | null; created_at: string; hidden_at: string | null }
const KIND_LABEL: Record<ReportRow['kind'], string> = { question: '댓글', answer: '답글', experience: '예전 평가', team: '팀원 모집' };

/* ── 새 댓글 ── 신고되지 않은 것까지 최근 순으로 본다. 작성자는 익명 번호·표시만 온다. 이 탭을 열거나 쪽을 넘길 때만 읽는다. */
interface CommentRow { post_id: string; kind: 'question' | 'answer'; body: string; notice_title: string | null; role: string | null; anon_no: number | null; reports: number; created_at: string; hidden_at: string | null; total: number }
const COMMENTS_KEY = ['admin', 'comments'] as const;
const COMMENTS_PAGE = 20;
const COMMENT_ROLE: Record<string, string> = { writer: '글쓴이', operator: '운영진', former_writer: '이전 글쓴이', former_operator: '이전 운영진' };
/** 숨기기·다시 보이기. 실패하면 false. 신고 목록·새 댓글·대기 건수를 다시 받는다. */
function useSetHidden() {
  const { mutation } = useCustomMutation();
  const queryClient = useQueryClient();
  const set = async (kind: ReportRow['kind'], postId: string, hidden: boolean) => {
    let done = true;
    try {
      await mutation.mutateAsync({ url: 'admin_set_hidden', method: 'post', values: { p_kind: kind, p_post_id: postId, p_hidden: hidden } });
    } catch { done = false; }
    void queryClient.invalidateQueries({ predicate: (query) => { const key = JSON.stringify(query.queryKey); return key.includes('"reports"') || key.includes('"comments"') || key.includes('admin_overview'); } });
    return done;
  };
  return { set, busy: mutation.isPending };
}
function HideControls({ hidden, noun, busy, onSet }: { hidden: boolean; noun: '글' | '댓글'; busy: boolean; onSet: (hidden: boolean) => void }) {
  return <div className="flex flex-wrap items-center gap-[6px] min-[720px]:justify-end">
    {hidden ? <span className={BADGE_TONE.danger}>숨김</span> : null}
    {hidden
      ? <Confirm label="다시 보이기" question={`이 ${noun}을 다시 보이게 할까요?`} danger={false} disabled={busy} onConfirm={() => onSet(false)} />
      : <Confirm label="숨기기" question={noun === '댓글' ? '이 댓글을 숨길까요? 쓴 사람은 30일 동안 이 글에 댓글을 못 씁니다' : `이 ${noun}을 숨길까요?`} disabled={busy} onConfirm={() => onSet(true)} />}
  </div>;
}
function useComments(page: number) {
  const client = useContext(AdminClient);
  return useQuery({
    queryKey: [...COMMENTS_KEY, page], enabled: !!client, retry: 1, staleTime: 30_000, refetchOnWindowFocus: false, placeholderData: keepPreviousData,
    queryFn: async () => {
      const { data, error } = await client!.rpc('admin_list_comments', { p_limit: COMMENTS_PAGE, p_offset: (page - 1) * COMMENTS_PAGE });
      if (error) throw Object.assign(new Error(error.message), { statusCode: error.code === '42501' ? 403 : 500 });
      return (Array.isArray(data) ? data : []) as CommentRow[];
    },
  });
}

function CommentsSection({ page, setPage, query }: { page: number; setPage: (page: number) => void; query: ReturnType<typeof useComments> }) {
  const { set, busy } = useSetHidden();
  const [error, setError] = useState('');
  const rows = query.data ?? [];
  const total = Number(rows[0]?.total ?? 0);
  // 마지막 쪽의 댓글이 지워져 비면 앞 쪽으로 간다.
  useEffect(() => { if (page > 1 && !query.isPlaceholderData && query.data?.length === 0) setPage(page - 1); }, [page, query.data, query.isPlaceholderData]);
  return <Section title="새 댓글" action={total ? <span className={SIDE_INFO}>{total}개</span> : undefined}>
    {error ? <p className={`${ERROR_TEXT} mb-[8px]`} role="alert">{error}</p> : null}
    {query.isError && !query.data ? <Failed onRetry={() => { void query.refetch(); }} /> : !query.data ? <EmptyLoading />
      : rows.length === 0 ? <Empty>아직 댓글이 없습니다</Empty>
      : <div className={BOX}>{rows.map((row) => <div key={row.post_id} className={`${ROW} min-[720px]:items-start`}>
        <div className={ROW_MAIN}>
          <p className={ROW_META}>{[KIND_LABEL[row.kind], row.notice_title, row.role ? COMMENT_ROLE[row.role] ?? row.role : row.anon_no ? `익명 ${row.anon_no}` : null, ago(row.created_at), row.reports ? `신고 ${row.reports}` : null].filter(Boolean).join(' · ')}</p>
          <p className={`${ROW_TITLE} mt-[2px] font-normal whitespace-pre-line`}>{row.body}</p>
        </div>
        <HideControls hidden={!!row.hidden_at} noun="댓글" busy={busy || query.isPlaceholderData}
          onSet={(hidden) => { setError(''); void set(row.kind, row.post_id, hidden).then((done) => { if (!done) setError('바꾸지 못했습니다. 다시 시도해 주세요.'); }); }} />
      </div>)}</div>}
    <Pager label="새 댓글 쪽" page={page} pages={total ? Math.ceil(total / COMMENTS_PAGE) : page} busy={query.isFetching} onPage={setPage} />
  </Section>;
}

function ReportsPage({ pending }: { pending: boolean }) {
  const [commentsPage, setCommentsPage] = useState(1);
  const comments = useComments(commentsPage);
  const newPosts = useNewClubPosts();
  const list = useAdminList<ReportRow>('reports', {});
  const hide = useSetHidden();
  const [error, setError] = useState('');
  const set = async (row: ReportRow, hidden: boolean) => {
    setError('');
    if (!await hide.set(row.kind, row.post_id, hidden)) setError('바꾸지 못했습니다. 다시 시도해 주세요.');
  };
  const rows = list.query.data?.data ?? [];
  if (useInitialPending(pending || list.query.isPending || comments.isPending || newPosts.isPending)) return <AdminPending />;
  return <>
  <PendingClubPostsSection /><ClubReportsSection /><NewClubPostsSection posts={newPosts.data ?? []} />
  <Section title="신고된 글">
    <p className={`${NOTE_TEXT} mb-[8px]`}>신고 3건이면 숨겨집니다. 다시 보이게 하면 신고 기록도 지워집니다.</p>
    {error ? <p className={ERROR_TEXT} role="alert">{error}</p> : null}
    {list.query.isError && !list.query.data ? <Failed onRetry={() => { void list.query.refetch(); }} /> : !list.query.data ? <EmptyLoading />
      : rows.length === 0 ? <Empty>신고된 글이 없습니다</Empty>
      : <div className={BOX}>{rows.map((row) => <div key={`${row.kind}-${row.post_id}`} className={`${ROW} min-[720px]:items-start`}>
        <div className={ROW_MAIN}>
          <p className={ROW_META}>{[KIND_LABEL[row.kind], row.notice_title, row.reports ? `신고 ${row.reports}` : null, row.last_reported_at ? `${ago(row.last_reported_at)} 신고` : null].filter(Boolean).join(' · ')}</p>
          <p className={`${ROW_TITLE} mt-[2px] font-normal whitespace-pre-line`}>{row.body}</p>
        </div>
        <HideControls hidden={!!row.hidden_at} noun="글" busy={hide.busy} onSet={(hidden) => { void set(row, hidden); }} />
      </div>)}</div>}
  </Section>
  <CommentsSection page={commentsPage} setPage={setCommentsPage} query={comments} />
  </>;
}

interface BoardRequestRow { id: string; name: string; url: string; status: string; source_id: string | null; created_at: string; processed_at: string | null; requester_email: string | null }
interface FeedbackRow { id: string; kind: string; body: string; reply_email: string | null; created_at: string; user_email: string | null; resolved_at?: string | null }
const REQUEST_STATUS: Record<string, { text: string; tone: keyof typeof TONE }> = {
  pending: { text: '확인 중', tone: 'run' }, review: { text: '직접 확인 필요', tone: 'warn' }, added: { text: '추가됨', tone: 'ok' }, failed: { text: '추가 못 함', tone: 'bad' },
};
const FEEDBACK_KIND: Record<string, string> = { bug: '문제 신고', idea: '제안', question: '질문' };

/** 문의 한 건. 첫 줄 오른쪽에 [반영함](보조 단추), 이미 반영했으면 "반영함 · 날짜"와 [되돌리기]. */
function FeedbackItem({ row, resolvedAt, busy, onSet }: { row: FeedbackRow; resolvedAt: string | null; busy: boolean; onSet: (row: FeedbackRow, resolved: boolean) => void }) {
  // 반영 조작은 항상 첫 줄 오른쪽 끝(높이 44px)에 둔다. 본문은 그 아래, 답장 주소는 있을 때만 맨 아래라 줄마다 조작 자리가 같다.
  return <div className={`${ROW} gap-[2px]! py-[6px]! min-[1280px]:grid-cols-1! min-[1280px]:gap-[2px]!`}>
    <div className="flex min-h-[44px] items-center justify-between gap-[8px]">
      <p className={`${ROW_META} mt-0 min-w-0`}>{[FEEDBACK_KIND[row.kind] ?? row.kind, row.user_email, `${ago(row.created_at)}`].filter(Boolean).join(' · ')}</p>
      <div className="flex flex-none items-center gap-[4px]">
        {resolvedAt
          ? <><span className={`${STATUS_META} ${STATUS_TONE.result}`}>반영함 · {monthDay(resolvedAt)}</span><button type="button" className={TEXT_BUTTON} disabled={busy} onClick={() => onSet(row, false)}>되돌리기</button></>
          : <button type="button" className={`${DEVICE_ACTION} self-center!`} disabled={busy} onClick={() => onSet(row, true)}>반영함</button>}
      </div>
    </div>
    <p className={`${ROW_TITLE} font-normal whitespace-pre-line`}>{row.body}</p>
    {row.reply_email ? <p className={`${ROW_META} mt-[2px] pb-[6px]`}>답장 받을 주소 {row.reply_email}</p> : <span className="pb-[6px]" aria-hidden="true" />}
  </div>;
}

function RequestsPage({ pending: entryPending }: { pending: boolean }) {
  const clubs = useClubChoicesQuery();
  const requests = useAdminList<BoardRequestRow>('board_requests', {});
  const feedback = useAdminList<FeedbackRow>('feedback', {});
  const requestRows = requests.query.data?.data ?? [];
  const feedbackRows = feedback.query.data?.data ?? [];
  const queryClient = useQueryClient();
  const { mutation } = useCustomMutation();
  // 누르면 바로 바뀐 것처럼 보이고(낙관적), 실패하면 되돌린다. 값은 서버가 돌려준 반영 시각이다.
  const [override, setOverride] = useState<Record<string, string | null>>({});
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState('');
  const resolvedOf = (row: FeedbackRow) => (row.id in override ? override[row.id] : row.resolved_at) ?? null;
  const openRows = feedbackRows.filter((row) => !resolvedOf(row));
  const doneRows = feedbackRows.filter((row) => resolvedOf(row)).sort((a, b) => (resolvedOf(b) ?? '').localeCompare(resolvedOf(a) ?? ''));
  const set = async (row: FeedbackRow, resolved: boolean) => {
    if (pending.has(row.id)) return;
    setError('');
    const before = resolvedOf(row);
    setPending((prev) => new Set(prev).add(row.id));
    setOverride((prev) => ({ ...prev, [row.id]: resolved ? new Date().toISOString() : null }));
    try {
      const result = await mutation.mutateAsync({ url: 'admin_set_feedback_resolved', method: 'post', values: { p_id: row.id, p_resolved: resolved } });
      const at = (result as { data?: unknown })?.data;
      setOverride((prev) => ({ ...prev, [row.id]: resolved ? (typeof at === 'string' ? at : new Date().toISOString()) : null }));
      // 문의 목록과 개요(대기 건수)만 다시 받는다. 받은 뒤에는 서버 값이 이기도록 이 줄의 임시 값을 지운다.
      void queryClient.invalidateQueries({ predicate: (query) => { const key = JSON.stringify(query.queryKey); return key.includes('"feedback"') || key.includes('admin_overview'); } })
        .then(() => setOverride((prev) => { const next = { ...prev }; delete next[row.id]; return next; }));
    } catch (caught) {
      setOverride((prev) => ({ ...prev, [row.id]: before }));
      // 관리자 권한이 없어졌으면 설정 틀의 권한 거부 경로(MutationCache onError)가 화면을 닫는다. 일반 오류 문구는 그 밖의 실패에만 쓴다.
      const code = (caught as { code?: string } | null)?.code;
      if (!denied(caught) && code !== '42501' && !/admin_only/.test((caught as Error | null)?.message ?? '')) setError('바꾸지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setPending((prev) => { const next = new Set(prev); next.delete(row.id); return next; });
    }
  };
  const requestSection = (
    <Section title="게시판 추가 요청">
      {requests.query.isError && !requests.query.data ? <Failed onRetry={() => { void requests.query.refetch(); }} /> : !requests.query.data ? <EmptyLoading />
        : requestRows.length === 0 ? <Empty>받은 요청이 없습니다</Empty>
        : <div className={BOX}>{requestRows.map((row) => {
          const status = REQUEST_STATUS[row.status] ?? { text: row.status, tone: 'ok' as const };
          return <div key={row.id} className={ROW}>
            <div className={ROW_MAIN}>
              <p className={ROW_TITLE}>{row.name}</p>
              <p className={ROW_META}>{/^https:\/\//i.test(row.url) ? <a href={row.url} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-ink-3 underline underline-offset-[3px]">{row.url}</a> : <span className="break-all">{row.url}</span>}</p>
              <p className={ROW_META}>{[row.requester_email, `${ago(row.created_at)} 요청`, row.source_id].filter(Boolean).join(' · ')}</p>
            </div>
            <p className={`m-0 inline-flex items-center gap-[6px] text-[14px] font-semibold ${ROW_SIDE} ${TONE[status.tone]}`}><span aria-hidden="true" className={`size-[8px] rounded-full ${DOT[status.tone]}`} />{status.text}</p>
          </div>;
        })}</div>}
    </Section>
  );
  const feedbackSection = (
    <Section title="문의">
      {error ? <p className={`${ERROR_TEXT} mb-[8px]`} role="alert">{error}</p> : null}
      {feedback.query.isError && !feedback.query.data ? <Failed onRetry={() => { void feedback.query.refetch(); }} /> : !feedback.query.data ? <EmptyLoading />
        : feedbackRows.length === 0 ? <Empty>받은 문의가 없습니다</Empty>
        : <>
          {openRows.length ? <div className={BOX}>{openRows.map((row) => <FeedbackItem key={row.id} row={row} resolvedAt={null} busy={pending.has(row.id)} onSet={set} />)}</div> : <Empty>반영할 문의가 없습니다.</Empty>}
          {doneRows.length ? <>
            <p className={`${NOTE_TEXT} mt-[20px] mb-[4px] font-semibold`}>반영함 {doneRows.length}건</p>
            <div className={BOX}>{doneRows.map((row) => <FeedbackItem key={row.id} row={row} resolvedAt={resolvedOf(row)} busy={pending.has(row.id)} onSet={set} />)}</div>
          </> : null}
        </>}
    </Section>
  );
  // 할 일(반영할 문의)이 있으면 문의가 위, 없으면 요청이 위.
  const todoFirst = openRows.length > 0;
  if (useInitialPending(entryPending || requests.query.isPending || feedback.query.isPending || clubs.isPending)) return <AdminPending />;
  return <>
    <OperatorRequestsSection />
    {todoFirst ? <>{feedbackSection}{requestSection}</> : <>{requestSection}{feedbackSection}</>}
    <ClubQuickRegister clubs={clubs.data ?? []} />
  </>;
}

/* ── 동아리 운영진 신청과 빠른 등록 ── */
const AdminClient = createContext<SupabaseClient | null>(null);
interface OperatorRequestRow { id: number; club_id: number | null; club_name: string | null; new_club_name: string | null; user_id: string; email: string | null; message: string | null; status: string; created_at: string }
const OP_KEY = ['admin', 'club-operator-requests'] as const;

/** 대기 중인 운영진 신청. 요청·문의 탭 배지와 구역이 같은 조회를 나눠 쓴다(함수가 아직 없으면 빈 목록).
 *  운영 탭에서는 다른 숫자 조회가 모두 끝난 뒤 흐름의 맨 끝에서만 받는다(`enabled: false`로 두고 흐름이 refetch). */
function useOperatorRequests(enabled = true) {
  const client = useContext(AdminClient);
  return useQuery({
    queryKey: OP_KEY, enabled: !!client && enabled, retry: false, staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await client!.rpc('admin_list_operator_requests', { p_status: 'pending' });
      if (error) throw error;
      return (Array.isArray(data) ? data : []) as OperatorRequestRow[];
    },
  });
}
const usePendingOperatorRequests = (): OperatorRequestRow[] => useOperatorRequests().data ?? [];

interface ClubChoice { id: number; name: string; kind: ClubKind }
function useClubChoicesQuery() {
  const client = useContext(AdminClient);
  return useQuery({
    queryKey: ['admin', 'club-choices'], enabled: !!client, retry: false, staleTime: Infinity,
    queryFn: async () => {
      const { data, error } = await client!.from('clubs').select('id, name, kind').is('removed_at', null).order('name').limit(400);
      if (error) throw error;
      return ((data ?? []) as ClubChoice[]).map((row) => ({ ...row, id: Number(row.id) }));
    },
  });
}
const useClubChoices = (): ClubChoice[] => useClubChoicesQuery().data ?? [];

/** 동아리 하나 고르기. 143곳이라 펼친 목록 안에서 스크롤한다. */
function ClubPicker({ label, clubs, value, onPick }: { label: string; clubs: readonly ClubChoice[]; value: string; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return <div className="grid gap-[4px]">
    <span className="text-[13px] font-medium text-ink-2">{label}</span>
    <MenuSelect label={label} toolbar wide value={value} open={open} setOpen={setOpen} onPick={onPick}
      options={[{ id: '', label: '동아리 고르기' }, ...clubs.map((club) => ({ id: String(club.id), label: `${club.name} (${CLUB_KIND_LABEL[club.kind]})` }))]} />
  </div>;
}

function OperatorRequestsSection() {
  const rows = usePendingOperatorRequests();
  return <Section title="동아리 운영진 신청" action={rows.length ? <span className={SIDE_INFO}>대기 {rows.length}건</span> : undefined}>
    {rows.length === 0 ? <Empty>대기 중인 신청이 없습니다</Empty>
      : <div className={BOX}>{rows.map((row) => <OperatorRequestItem key={row.id} row={row} />)}</div>}
  </Section>;
}

function OperatorRequestItem({ row }: { row: OperatorRequestRow }) {
  const client = useContext(AdminClient);
  const queryClient = useQueryClient();
  const clubs = useClubChoices();
  const [mode, setMode] = useState<'approve' | 'reject' | null>(null);
  const [clubId, setClubId] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fresh = row.club_id == null;
  const decide = async (approve: boolean) => {
    if (busy || !client) return;
    if (approve && fresh && !clubId) { setError('연결할 동아리를 골라 주세요'); return; }
    setBusy(true); setError('');
    const { error: failed } = await client.rpc('admin_decide_operator_request', { p_id: row.id, p_approve: approve, p_club_id: approve && fresh ? Number(clubId) : null, p_reason: approve ? null : reason.trim() || null });
    setBusy(false);
    if (failed) { setError(clubOpError(failed)); return; }
    void queryClient.invalidateQueries({ queryKey: OP_KEY });
  };
  return <div className={`${ROW} min-[720px]:items-start`}>
    <div className={ROW_MAIN}>
      <p className={ROW_TITLE}>{row.club_name ?? row.new_club_name}{fresh ? <span className={`${BADGE} ml-[6px]`}>새 동아리</span> : null}</p>
      <p className={ROW_META}>{[row.email, `${ago(row.created_at)} 신청`].filter(Boolean).join(' · ')}</p>
      {row.message ? <p className={`${ROW_META} whitespace-pre-line`}>{row.message}</p> : null}
      {mode === 'approve' && fresh ? <div className="mt-[8px]"><ClubPicker label="연결할 동아리" clubs={clubs} value={clubId} onPick={setClubId} /></div> : null}
      {mode === 'reject' ? <label className="mt-[8px] grid gap-[4px] text-[13px] font-medium text-ink-2">거절 이유 (선택)
        <input className={`${SETTINGS_INPUT} w-full`} maxLength={REJECT_MAX} value={reason} onChange={(event) => setReason(event.currentTarget.value)} /></label> : null}
      {error ? <p className={`${ERROR_TEXT} mt-[4px]`} role="alert">{error}</p> : null}
    </div>
    <div className="flex flex-wrap items-center gap-[6px] min-[720px]:justify-end">
      {mode === null ? <>
        <button type="button" className={DEVICE_ACTION} disabled={busy} onClick={() => { if (fresh) setMode('approve'); else void decide(true); }}>승인</button>
        <button type="button" className={DEVICE_ACTION} disabled={busy} onClick={() => setMode('reject')}>거절</button>
      </> : <>
        <button type="button" className={DEVICE_ACTION} disabled={busy} onClick={() => { void decide(mode === 'approve'); }}>{mode === 'approve' ? '승인하기' : '거절하기'}</button>
        <button type="button" className={TEXT_BUTTON} disabled={busy} onClick={() => { setMode(null); setError(''); }}>취소</button>
      </>}
    </div>
  </div>;
}

/** 인스타그램 게시물 주소와 동아리·마감만 받아 제보로 올린다(관리자도 제보 글로 올라가 "공식"이 아니다). */
function ClubQuickRegister({ clubs }: { clubs: ClubChoice[] }) {
  const client = useContext(AdminClient);
  const [form, setForm] = useState({ clubId: '', url: '', deadline: '', always: false });
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const tomorrow = new Date(Date.now() + 9 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
  const set = (patch: Partial<typeof form>) => { setForm((cur) => ({ ...cur, ...patch })); setError(''); setDone(false); };
  const submit = async () => {
    if (busy || !client) return;
    const club = clubs.find((item) => String(item.id) === form.clubId);
    const url = safeInstagramUrl(form.url.trim());
    if (!club) { setError('동아리를 골라 주세요'); return; }
    if (!url) { setError('인스타그램 게시물 주소(www.instagram.com/p/…)를 넣어 주세요'); return; }
    if (!form.always && !(deadlineIso(form.deadline) && form.deadline >= tomorrow)) { setError('마감일은 내일부터 고를 수 있습니다'); return; }
    setBusy(true);
    const { error: failed } = await client.rpc('club_submit_recruitment', {
      p_club_name: club.name, p_category: club.kind, p_deadline: form.always ? null : deadlineIso(form.deadline), p_always_open: form.always,
      p_apply_url: null, p_instagram_url: url, p_summary: null,
    });
    setBusy(false);
    if (failed) { setError(clubOpError(failed)); return; }
    setForm({ clubId: form.clubId, url: '', deadline: '', always: false }); setDone(true);
  };
  return <Section title="동아리 빠른 등록">
    <form className={`${BOX} grid gap-[12px] py-[12px]`} noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <ClubPicker label="동아리" clubs={clubs} value={form.clubId} onPick={(clubId) => set({ clubId })} />
      <label className="grid gap-[4px] text-[13px] font-medium text-ink-2">인스타그램 게시물 주소
        <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://www.instagram.com/p/…" autoComplete="off" value={form.url} onChange={(event) => set({ url: event.currentTarget.value })} /></label>
      <SwitchRow checked={form.always} onChange={(always) => set({ always })} label="상시 모집" />
      {form.always ? null : <label className="grid gap-[4px] text-[13px] font-medium text-ink-2">마감일
        <input type="date" className={`${SETTINGS_INPUT} w-full`} min={tomorrow} value={form.deadline} onChange={(event) => set({ deadline: event.currentTarget.value })} /></label>}
      {error ? <p className={ERROR_TEXT} role="alert">{error}</p> : null}
      {done ? <p className={NOTE_TEXT} role="status">제보로 올렸습니다</p> : null}
      <button type="submit" className={SOLID_BUTTON} disabled={busy} aria-busy={busy}>올리기</button>
    </form>
  </Section>;
}

/* ── 새로 올라온 모집 글 ── */
interface NewClubPost { restorable?: boolean; notice_id: string; title: string; club_name: string | null; category: string | null; body: string | null; flagged: boolean; hidden: boolean; official: boolean; created_at: string }
const NEW_CLUB_KEY = ['admin', 'club-new-posts'] as const;
/** 관리자 알림을 누르면 오는 곳. 표시 검사에 걸려 숨은 글은 앱에서 열리지 않아 여기서 본다. */
interface PendingClubPost {
  ref: string; notice_id: string | null; version: number; club_name: string; category: string; official: boolean; flagged: boolean; updated_at: string;
  next: Record<string, unknown>; prev: Record<string, unknown> | null; photos?: number; hidden?: boolean;
}
const PENDING_CLUB_KEY = ['admin', 'club-pending-posts'] as const;
const PENDING_FIELDS = [['title', '제목'], ['body', '본문'], ['deadline', '마감'], ['apply_url', '지원 링크'], ['instagram_url', '인스타그램']] as const;
function pendingValue(row: Record<string, unknown>, key: string): string {
  if (key === 'deadline') return row.always_open === true ? '상시 모집' : deadlineDate(row.deadline == null ? null : String(row.deadline)) || '없음';
  return typeof row[key] === 'string' && row[key] ? String(row[key]) : '없음';
}
/** 올린 사람이 적은 링크. http(s)만 새 탭으로 열고, 그 밖의 형식은 글자로만 보인다. 글자에 속지 않게 실제 도메인을 함께 적는다. */
function PendingLink({ value, prefix }: { value: string; prefix: string }) {
  const href = contactHref(value);
  if (!href) return <>{prefix}{value}</>;
  return <>{prefix}<a className="contact-link flex min-h-[44px] flex-col justify-center break-all text-accent no-underline" href={href} target="_blank" rel="noopener noreferrer">
    <span className="underline underline-offset-[3px]">{value}</span><span className={NOTE_TEXT}>실제 도메인 {new URL(href).hostname}</span></a></>;
}
function usePendingClubPosts(enabled = true) {
  const client = useContext(AdminClient);
  return useQuery({
    queryKey: PENDING_CLUB_KEY, enabled: !!client && enabled, retry: false, staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await client!.rpc('admin_list_club_pending');
      if (error) throw error;
      return (Array.isArray(data) ? data : []) as PendingClubPost[];
    },
  });
}

/** 확인을 기다리는 모집 글. 올리기는 본 버전을 함께 보내, 그사이 바뀌었으면 거절된다. 수정은 바뀐 칸만 전·후로 보인다. */
function PendingClubPostsSection() {
  const query = usePendingClubPosts();
  const rows = query.data ?? [];
  // 처리하면 줄이 빠지고, 내용이 바뀌면 줄이 새 버전으로 다시 그려진다. 결과 안내는 줄이 아니라 여기에 둔다.
  const [result, setResult] = useState<PendingResult | null>(null);
  const changedRow = !!result?.changed && rows.some((row) => row.ref === result.changed);
  const toast = result && !result.changed ? result.text : '';
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setResult(null), 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  return <Section title="확인할 모집 글" action={rows.length ? <span className={SIDE_INFO}>{rows.length}건</span> : undefined}>
    {result?.changed && !changedRow ? <p className={`${ERROR_TEXT} mb-[8px]`} role="alert">{result.text}</p> : null}
    {/* 어느 줄에서 눌러도 보이게 앱의 토스트 자리에 둔다. */}
    <div className={`toast ${TOAST_SHELL} ${TOAST_PLACE}`} role="status" hidden={!toast}>{toast}</div>
    {query.data === undefined ? query.isError ? <Failed onRetry={() => { void query.refetch(); }} /> : <EmptyLoading />
      : rows.length === 0 ? <Empty>확인할 모집 글이 없습니다</Empty>
        : <div className={BOX}>{rows.map((row) => <PendingClubRow key={`${row.ref}:${row.version}`} row={row} onResult={setResult}
          notice={result?.changed === row.ref ? result.text : ''} />)}</div>}
  </Section>;
}
/** 두 누름 줄은 같은 순서(왼쪽 보조, 오른쪽 주 동작)로 모은다. 휴대폰은 엄지 쪽(오른쪽), PC는 내용 시작선. */
const PENDING_ACTIONS = 'flex w-full flex-wrap items-center justify-end gap-[8px] min-[720px]:justify-start';
/** changed: 그사이 바뀌어 처리하지 못한 글. */
interface PendingResult { text: string; changed?: string }
function PendingClubRow({ row, notice, onResult }: { row: PendingClubPost; notice: string; onResult: (result: PendingResult | null) => void }) {
  const client = useContext(AdminClient);
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 사진이 있는 글은 다 보인 뒤에만 올린다.
  const [photoState, setPhotoState] = useState<PhotoState>(row.photos ? 'loading' : 'ready');
  // 다시 그려지기 전에 두 번 눌러도 한 번만 보낸다.
  const sending = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    if (rejecting) panel.current?.focus();
    else if (cancelled.current) { cancelled.current = false; opener.current?.focus(); }
  }, [rejecting]);
  // 그사이 바뀐 글은 바뀐 내용을 처음부터 다시 보게 카드 처음으로 옮긴다.
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!notice) return;
    card.current?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: 'start' });
  }, [notice]);
  const title = pendingValue(row.next, 'title');
  const act = async (rpc: string, params: Record<string, unknown>, done: string) => {
    if (sending.current || !client) return;
    sending.current = true;
    setBusy(true); setError(''); onResult(null);
    const { error: failed } = await client.rpc(rpc, { p_ref: row.ref, p_version: row.version, ...params });
    const text = failed?.message ?? '';
    const changed = text.includes('club_changed');
    if (failed && !changed) {
      setError(text.includes('club_deadline_passed') ? '마감일이 지나 올릴 수 없습니다' : text.includes('club_not_operator') ? '올린 사람이 이제 운영진이 아닙니다. 돌려보내 주세요' : text.includes('club_closed') ? '마감한 글입니다. 돌려보내 주세요' : text.includes('club_uploading') ? '사진을 올리는 중입니다. 잠시 뒤 다시 눌러 주세요' : '처리하지 못했습니다. 다시 시도해 주세요');
    } else {
      onResult(changed ? { text: '그사이 내용이 바뀌었습니다. 다시 확인해 주세요', changed: row.ref } : { text: `'${title}' ${done}` });
      // 새 목록이 올 때까지 단추를 막아 둔다.
      await Promise.all([queryClient.invalidateQueries({ queryKey: PENDING_CLUB_KEY }), queryClient.invalidateQueries({ queryKey: NEW_CLUB_KEY })]);
    }
    sending.current = false;
    setBusy(false);
  };
  const fields = PENDING_FIELDS.filter(([key]) => row.prev
    ? pendingValue(row.prev, key) !== pendingValue(row.next, key)
    // 새 글의 제목은 줄 머리에 이미 있다.
    : key !== 'title' && pendingValue(row.next, key) !== '없음');
  const shown = (key: string, from: Record<string, unknown>, prefix: string) => key === 'apply_url' || key === 'instagram_url'
    ? <PendingLink value={pendingValue(from, key)} prefix={prefix} /> : <>{prefix}{pendingValue(from, key)}</>;
  // 글과 글 사이는 띠로 나누고, PC에서 내용은 720px 안에 둔다.
  return <div ref={card} tabIndex={-1} role="group" aria-label={title} className={`${ROW} scroll-mt-[72px] py-[20px]! [.setting+&]:border-t-[8px]! [.setting+&]:border-sunken! min-[720px]:[&>*]:max-w-[720px] min-[1280px]:flex! min-[1280px]:items-stretch!`}>
    <div className={ROW_MAIN}>
      <p className={ROW_TITLE}>{title}{row.notice_id ? <span className={`${BADGE_TONE.accent} ml-[6px]`}>수정</span> : null}{row.flagged ? <span className={`${BADGE_TONE.soon} ml-[6px]`}>종교·정치 확인</span> : null}</p>
      <p className={ROW_META}>{[row.club_name, row.category, row.notice_id ? null : '새 글', row.official ? '공식' : '제보', ago(row.updated_at)].filter(Boolean).join(' · ')}</p>
      <dl className="m-0 mt-[8px] grid gap-[6px]">{fields.map(([key, label]) => <div key={key} className="grid gap-[2px]">
        <dt className="text-[13px] font-medium text-ink-2">{label}</dt>
        {row.prev ? <dd className="m-0 whitespace-pre-line rounded-sm bg-sunken px-[8px] py-[6px] text-[13px] leading-[19px] text-ink-2 [overflow-wrap:anywhere]">{shown(key, row.prev, '전: ')}</dd> : null}
        <dd className={`m-0 whitespace-pre-line text-[14px] leading-[20px] text-ink [overflow-wrap:anywhere] ${row.prev ? 'rounded-sm bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-[8px] py-[6px] font-medium' : ''}`}>{shown(key, row.next, row.prev ? '후: ' : '')}</dd>
      </div>)}</dl>
      {row.photos ? <div className="mt-[8px] grid gap-[4px]"><p className="m-0 text-[13px] font-medium text-ink-2">새 사진 {row.photos}장</p><ClubReportPhotos noticeId={row.ref} auto expected={row.photos} onState={setPhotoState} failNote={row.hidden ? undefined : '다시 불러와야 올릴 수 있습니다'} /></div> : null}
      {!row.hidden && photoState === 'loading' ? <p className={`${NOTE_TEXT} mt-[8px]`}>사진을 다 불러오면 올릴 수 있습니다</p> : null}
      {row.hidden ? <p className={`${ERROR_TEXT} mt-[8px]`}>숨긴 글의 수정이라 올릴 수 없습니다. 돌려보내면 목록에서 빠집니다</p> : null}
      {notice || error ? <p className={`${ERROR_TEXT} mt-[8px]`} role="alert">{error || notice}</p> : null}
    </div>
    {rejecting ? <div ref={panel} tabIndex={-1} role="group" aria-label="돌려보내기" className="grid w-full gap-[8px]">
      <p className="m-0 text-[13px] font-medium text-ink-2">돌려보내는 이유</p>
      <SegmentedChoice label="돌려보내는 이유" options={REJECT_REASONS} value={reason || null} onPick={setReason} disabled={busy} grid columns={2} touchHeight />
      <p className={NOTE_TEXT}>{reason ? '올린 사람에게 돌려보낼까요?' : '이유를 고르면 돌려보낼 수 있습니다'}</p>
      <div className={PENDING_ACTIONS}>
        <button type="button" className={GHOST_BUTTON} disabled={busy} onClick={() => { cancelled.current = true; setReason(''); setRejecting(false); }}>취소</button>
        <button type="button" className={DANGER_BUTTON} disabled={busy || !reason} aria-busy={busy} onClick={() => { void act('admin_reject_club_post', { p_reason: reason }, '글을 돌려보냈습니다'); }}>돌려보내기</button>
      </div>
    </div> : <div className={`${PENDING_ACTIONS} has-[[role=group]]:[&>button]:hidden`}>
      <button ref={opener} type="button" className={GHOST_BUTTON} disabled={busy} onClick={() => setRejecting(true)}>돌려보내기</button>
      {row.hidden ? null : <Confirm label="올리기" question={row.flagged ? '종교·정치 내용일 수 있습니다. 그래도 올릴까요?' : '이 글을 올릴까요?'} detail={title} detailNote={row.club_name} danger={false}
        disabled={busy || photoState !== 'ready'} triggerClass={SOLID_BUTTON} onConfirm={() => { void act('admin_approve_club_post', {}, '글을 올렸습니다'); }} />}
    </div>}
  </div>;
}

function useNewClubPosts() {
  const client = useContext(AdminClient);
  return useQuery({
    queryKey: NEW_CLUB_KEY, enabled: !!client, retry: false, staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await client!.rpc('admin_list_new_club_posts');
      if (error) throw error;
      return (Array.isArray(data) ? data : []) as NewClubPost[];
    },
  });
}

function NewClubPostsSection({ posts: rows }: { posts: NewClubPost[] }) {
  const client = useContext(AdminClient);
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (rpc: string, params: Record<string, unknown>) => {
    if (busy || !client) return;
    setBusy(true); setError('');
    const { data, error: failed } = await client.rpc(rpc, params);
    setBusy(false);
    if (failed || data === false) { setError(data === false ? '표시 검사에 걸려 그 게시판에는 보일 수 없습니다.' : '처리하지 못했습니다. 다시 시도해 주세요.'); return; }
    void queryClient.invalidateQueries({ queryKey: NEW_CLUB_KEY });
  };
  if (!rows.length) return null;
  return <Section title="새 모집 글" action={<span className={SIDE_INFO}>{rows.length}건</span>}>
    {error ? <p className={`${ERROR_TEXT} mb-[8px]`} role="alert">{error}</p> : null}
    <div className={BOX}>{rows.map((row) => <div key={row.notice_id} className={`${ROW} min-[720px]:items-start`}>
      <div className={ROW_MAIN}>
        <p className={ROW_TITLE}>{row.title}{row.flagged ? <span className={`${BADGE_TONE.soon} ml-[6px]`}>확인 필요</span> : null}</p>
        <p className={ROW_META}>{[row.club_name, row.category, row.official ? '공식' : '제보', ago(row.created_at)].filter(Boolean).join(' · ')}</p>
        {row.body ? <p className={`${NOTE_TEXT} whitespace-pre-line break-words`}>{row.body}</p> : null}
        <ClubReportPhotos noticeId={row.notice_id} />
      </div>
      <div className="flex flex-wrap items-center gap-[6px] min-[720px]:justify-end">
        {row.hidden
          ? <><span className={BADGE_TONE.danger}>숨김</span>{(row.restorable ? CLUB_BOARDS : []).map(([id, name]) => <Confirm key={id} label={`다시 보이기 · ${name}`} question={`${name}에 다시 보일까요?`} danger={false} disabled={busy} onConfirm={() => { void act('admin_restore_club_post', { p_notice_id: row.notice_id, p_source_id: id }); }} />)}</>
          : <Confirm label="숨기기" question="이 글을 숨길까요?" disabled={busy} onConfirm={() => { void act('admin_resolve_club_report', { p_notice_id: row.notice_id, p_action: 'hide' }); }} />}
      </div>
    </div>)}</div>
  </Section>;
}

/* ── 신고된 동아리 공고 ── */
/** 사진에는 글자 검사가 없어 처리하기 전에 눈으로 본다. 누를 때만 읽고, 확정 뒤 바뀐 사진은 표시한다. */
type PhotoState = 'loading' | 'failed' | 'ready';
function ClubReportPhotos({ noticeId, auto = false, expected = 0, onState, failNote }: { noticeId: string; auto?: boolean; expected?: number; onState?: (state: PhotoState) => void; failNote?: string }) {
  const client = useContext(AdminClient);
  const [photos, setPhotos] = useState<{ url: string; changed: boolean }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const state: PhotoState = failed ? 'failed' : photos && loaded >= photos.length ? 'ready' : 'loading';
  useEffect(() => { onState?.(state); }, [state]);   // eslint-disable-line react-hooks/exhaustive-deps
  const show = async () => {
    if (!client) return;
    setBusy(true);
    setFailed(false);
    setPhotos(null);
    setLoaded(0);
    setAttempt((value) => value + 1);
    try {
      const { data, error } = await client.rpc('admin_club_media', { p_notice_id: noticeId });
      if (error) throw error;
      const found = await Promise.all(((data ?? []) as { storage_path: string; changed: boolean }[]).map(async (row) => {
        const signed = await client.storage.from('club-media').createSignedUrl(row.storage_path, 600);
        if (signed.error) throw signed.error;
        return { url: signed.data.signedUrl, changed: row.changed };
      }));
      if (found.length < expected) throw new Error('photos_missing');
      setPhotos(found);
    } catch { setFailed(true); }
    setBusy(false);
  };
  // 확인할 글의 사진은 누르지 않아도 보인다(사진을 못 본 채 올리지 않게).
  useEffect(() => { if (auto) void show(); }, [client, noticeId]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (failed) return <div className="grid justify-items-start gap-[8px]" role="alert"><p className={ERROR_TEXT}>사진을 불러오지 못했습니다.{failNote ? ` ${failNote}` : ''}</p>
    <button type="button" className={GHOST_BUTTON} disabled={busy} onClick={() => { void show(); }}>다시 시도</button></div>;
  if (photos === null && auto) return <p className={NOTE_TEXT} role="status">사진을 불러오는 중</p>;
  if (photos === null) return <button type="button" className={`${TEXT_BUTTON} min-h-[44px]`} disabled={busy} aria-busy={busy} onClick={() => { void show(); }}>사진 보기</button>;
  if (!photos.length) return <p className={NOTE_TEXT}>올린 사진이 없습니다</p>;
  return <div className="flex flex-wrap gap-[8px]">{photos.map((photo, index) => <a key={`${attempt}:${photo.url}`} href={photo.url} target="_blank" rel="noopener noreferrer" className="grid justify-items-start gap-[2px]">
    <img className="size-[88px] rounded-sm bg-sunken object-cover" src={photo.url} alt={`올린 사진 ${index + 1}`} referrerPolicy="no-referrer"
      onLoad={() => setLoaded((value) => value + 1)} onError={onState ? () => setFailed(true) : undefined} />
    {photo.changed ? <span className={BADGE_TONE.danger}>올린 뒤 바뀜</span> : null}</a>)}</div>;
}

interface ClubReportRow { restorable?: boolean; notice_id: string; title: string; club_name: string | null; official: boolean; origin: string; report_count: number; last_reported_at: string | null; needs_review: boolean; hidden: boolean }
const CLUB_REPORT_KEY = ['admin', 'club-reported-posts'] as const;
function useClubReports(enabled = true) {
  const client = useContext(AdminClient);
  return useQuery({
    queryKey: CLUB_REPORT_KEY, enabled: !!client && enabled, retry: false, staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await client!.rpc('admin_list_reported_club_posts');
      if (error) throw error;
      const rows = (Array.isArray(data) ? data : []) as ClubReportRow[];
      return [...rows].sort((a, b) => Number(a.hidden) - Number(b.hidden) || Number(b.needs_review) - Number(a.needs_review) || b.report_count - a.report_count);
    },
  });
}
type ClubAction = 'dismiss' | 'close' | 'hide';
const CLUB_ACTIONS: readonly (readonly [ClubAction, string, string])[] = [['dismiss', '문제없음', '문제없는 글로 보고 신고를 정리할까요?'], ['close', '마감', '이 모집을 마감할까요?'], ['hide', '숨기기', '이 글을 숨길까요?']];
const CLUB_BOARDS: readonly (readonly ['club-campus' | 'club-federation', string])[] = [['club-campus', '동아리·학회'], ['club-federation', '외부 연합 동아리']];
function ClubReportsSection() {
  const client = useContext(AdminClient);
  const queryClient = useQueryClient();
  const rows = useClubReports().data ?? [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const restore = async (row: ClubReportRow, sourceId: string) => {
    if (busy || !client) return;
    setBusy(true); setError('');
    const { error: failed } = await client.rpc('admin_restore_club_post', { p_notice_id: row.notice_id, p_source_id: sourceId });
    setBusy(false);
    if (failed) { setError('처리하지 못했습니다. 다시 시도해 주세요.'); return; }
    void queryClient.invalidateQueries({ queryKey: CLUB_REPORT_KEY });
  };
  const resolve = async (row: ClubReportRow, action: ClubAction) => {
    if (busy || !client) return;
    setBusy(true); setError('');
    const { error: failed } = await client.rpc('admin_resolve_club_report', { p_notice_id: row.notice_id, p_action: action });
    setBusy(false);
    if (failed) { setError('처리하지 못했습니다. 다시 시도해 주세요.'); return; }
    void queryClient.invalidateQueries({ queryKey: CLUB_REPORT_KEY });
  };
  return <Section title="신고된 동아리 공고" action={rows.length ? <span className={SIDE_INFO}>{rows.length}건</span> : undefined}>
    {error ? <p className={`${ERROR_TEXT} mb-[8px]`} role="alert">{error}</p> : null}
    {rows.length === 0 ? <Empty>신고된 동아리 공고가 없습니다</Empty>
      : <div className={BOX}>{rows.map((row) => <div key={row.notice_id} className={`${ROW} min-[720px]:items-start`}>
        <div className={ROW_MAIN}>
          <p className={ROW_TITLE}>{row.title}{row.needs_review ? <span className={`${BADGE_TONE.soon} ml-[6px]`}>확인 필요</span> : null}</p>
          <p className={ROW_META}>{[row.club_name, row.official ? '공식' : '제보', clubOriginText(row.origin), `신고 ${row.report_count}`, row.last_reported_at ? `${ago(row.last_reported_at)} 신고` : null].filter(Boolean).join(' · ')}</p>
          <ClubReportPhotos noticeId={row.notice_id} />
        </div>
        <div className="flex flex-wrap items-center gap-[6px] min-[720px]:justify-end">
          {row.hidden
            ? <><span className={BADGE_TONE.danger}>숨김</span>{(row.restorable ? CLUB_BOARDS : []).map(([id, name]) => <Confirm key={id} label={`다시 보이기 · ${name}`} question={`${name}에 다시 보일까요?`} danger={false} disabled={busy} onConfirm={() => { void restore(row, id); }} />)}</>
            : CLUB_ACTIONS.map(([action, label, question]) => <Confirm key={action} label={label} question={question} danger={action === 'hide'} disabled={busy} onConfirm={() => { void resolve(row, action); }} />)}
        </div>
      </div>)}</div>}
  </Section>;
}
