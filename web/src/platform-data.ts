import type { SupabaseClient } from '@supabase/supabase-js';
import type { Notice, NoticeBody, NoticesFile } from './data';
import { PAUSED_SOURCES } from './notice-scope.ts';
import { PAGE_ROWS, readAllRows } from './paged-rows.ts';

// 로그인한 사용자만 읽는다(공지 표는 authenticated 전용). 개인 설정과 개인 응답은 오프라인 캐시에 넣지 않는다.
const NOTICE_COLUMNS = 'id,source_id,article_no,title,category,url,posted_on,pinned,deadline,first_seen,changed_at,change_kind,previous_title,dup_key,dup_text_key';

/** 공지 수천 행을 통째로 다시 받지 않게 하는 기억(2027-01-02 전송량 초과로 서비스가 멈춘 뒤 강화).
 * 서버의 notice_feed_signature(공지 개수와 가장 늦은 변경 시각)가 그대로면 직전 목록을 쓰고, 달라졌으면 그 뒤 바뀐 행만 받아 합친다.
 * 합친 개수가 서버의 개수와 다르면(지워진 공지가 있으면) 전체를 다시 받는다. at은 마지막으로 전체를 받은 시각이고, 하루가 지나면 안전망으로 전체를 받는다.
 * 출처 목록(작고 기준 시각이 들어 있다)은 항상 새로 읽는다. 기기에 저장할 때는 로그인 계정별로 구분한다. */
export interface FeedMemo { signature: string; at: number; notices: NoticesFile['notices'];
  /** 마지막으로 공지 행을 읽은 시각. 서명이 그대로여도 이 시각이 오래되면 변경분을 한 번 읽는다. */
  checked?: number }
export interface FeedRead { value: FeedMemo | null; restore?: Promise<FeedMemo | null>; downloaded?: boolean }
export const FEED_MEMO_MS = 24 * 60 * 60_000;
/** 늦게 커밋된 변경도 잡도록 마지막 변경 시각보다 이만큼 앞에서부터 다시 읽는다. */
export const FEED_OVERLAP_MS = 10 * 60_000;
/** 먼저 시작하고 늦게 커밋된 수정은 가장 늦은 변경 시각을 바꾸지 않아 서명에 드러나지 않는다. 이 간격마다 겹침 구간만 다시 읽어 잡는다. */
export const FEED_CHECK_MS = 60 * 60_000;
const feedMemoFresh = (memo: FeedMemo, now: number) => now >= memo.at && now - memo.at < FEED_MEMO_MS;

type FeedNotice = NoticesFile['notices'][number];
// DB의 정렬(en-US ICU)과 같은 순서로 글 번호를 비교한다.
const byId = new Intl.Collator('en-US').compare;
const desc = (a: string | null | undefined, b: string | null | undefined) => {
  const x = a ?? '', y = b ?? '';
  return x === y ? 0 : x < y ? 1 : -1;
};
/** 전체 조회와 같은 순서(게시일, 처음 본 시각, 번호 내림차순). */
const feedOrder = (a: FeedNotice, b: FeedNotice) => desc(a.posted_on, b.posted_on) || desc(a.first_seen, b.first_seen) || byId(b.id, a.id);

/** 바뀐 행을 직전 목록에 합친다. 개수가 서버와 다르면(삭제가 있으면) null. */
export function mergeFeed(known: readonly FeedNotice[], changed: readonly FeedNotice[], expectedRows: number): FeedNotice[] | null {
  const rows = new Map(known.map((n) => [n.id, n]));
  for (const notice of changed) rows.set(notice.id, notice);
  return rows.size === expectedRows ? [...rows.values()].sort(feedOrder) : null;
}

/** 서명을 못 읽으면(함수가 아직 없는 DB 등) null이라 기억을 쓰지 않고 전체를 읽는다. */
export async function readFeedSignature(client: SupabaseClient): Promise<string | null> {
  const { data, error } = await client.rpc('notice_feed_signature');
  const row = (Array.isArray(data) ? data[0] : data) as { total?: unknown; latest?: unknown } | null | undefined;
  if (error || !row || (typeof row.total !== 'number' && typeof row.total !== 'string')) return null;
  return `${row.total}|${typeof row.latest === 'string' ? row.latest : ''}`;
}

export async function loadPublicFeed(client: SupabaseClient, memo?: FeedRead, now = Date.now()): Promise<NoticesFile | null> {
  // external, coop 컬럼이 아직 없는 데이터베이스에서도 피드가 깨지지 않게 한 칸씩 줄여 다시 읽는다.
  const readSources = async () => {
    const read = (columns: string) => client.from('platform_sources').select(columns).order('id');
    for (const columns of ['id,name,url,last_success_at,external,coop,shared_board,club', 'id,name,url,last_success_at,external,coop,shared_board', 'id,name,url,last_success_at,external,coop', 'id,name,url,last_success_at,external']) {
      const result = await read(columns);
      if (!result.error) return result;
    }
    return read('id,name,url,last_success_at');
  };
  // expires_at 컬럼이 없는 데이터베이스에서는 빼고 다시 읽는다.
  const readNotices = async (expectedRows: number) => {
    // 같은 날짜 안의 순서를 원본(alert)처럼 (게시일, 처음 본 시각, 번호) 내림차순으로 고정한다. 정렬은 게시일만 보므로 이 입력 순서가 그대로 남는다.
    // 1000개(서버 최대 행 수)씩 나눠 끝까지 읽는다. 최신 1000개만 읽으면 게시일이 오래됐지만 마감이 남은 글이 빠진다.
    const read = (columns: string) => readAllRows((from, to) => client.from('platform_notices').select(columns)
      .order('posted_on', { ascending: false }).order('first_seen', { ascending: false }).order('id', { ascending: false }).range(from, to), expectedRows);
    const withExpiry = await read(`${NOTICE_COLUMNS},expires_at`);
    return withExpiry.error ? read(NOTICE_COLUMNS) : withExpiry;
  };
  // 직전에 받은 가장 늦은 변경 시각 뒤로 바뀐 행만 읽는다. 읽지 못하거나 한 쪽을 가득 채울 만큼 많으면 null(전체를 받는다).
  const readChanged = async (known: FeedMemo, expectedRows: number): Promise<FeedNotice[] | null> => {
    const latest = Date.parse(known.signature.slice(known.signature.indexOf('|') + 1));
    if (!Number.isFinite(latest)) return null;
    const { data, error } = await client.from('platform_notices').select(`${NOTICE_COLUMNS},expires_at`)
      .gte('updated_at', new Date(latest - FEED_OVERLAP_MS).toISOString()).order('id').limit(PAGE_ROWS);
    if (error || !data || data.length >= PAGE_ROWS) return null;
    return mergeFeed(known.notices, data as unknown as FeedNotice[], expectedRows);
  };
  // 출처와 기기 캐시는 서명과 병렬로 읽는다. 공지 조회는 서명을 얻은 뒤 시작해 그사이 생긴 변경을 다음 번에 감지한다.
  const checkedNotices = async () => {
    const [signature, restored] = await Promise.all([memo ? readFeedSignature(client).catch(() => null) : null, memo?.restore]);
    const known = memo?.value ?? restored;
    const expectedRows = Number(signature?.split('|')[0]);
    const fresh = known && signature && feedMemoFresh(known, now) ? known : null;
    const reuse = fresh && signature === fresh.signature && now - (fresh.checked ?? fresh.at) < FEED_CHECK_MS ? fresh : null;
    const merged = fresh && !reuse ? await readChanged(fresh, expectedRows) : null;
    if (merged) return { signature, reuse, at: fresh!.at, expectedRows, noticeResult: { data: merged, error: null } };
    const noticeResult = reuse ? { data: reuse.notices, error: null } : await readNotices(expectedRows);
    return { signature, reuse, at: now, expectedRows, noticeResult };
  };
  const [sourceResult, { signature, reuse, at, expectedRows, noticeResult }] = await Promise.all([readSources(), checkedNotices()]);
  if (sourceResult.error || noticeResult.error || !sourceResult.data?.length || !noticeResult.data?.length) return null;
  const sourceRows = sourceResult.data as unknown as { id: string; name: string; url: string; last_success_at: string | null; external?: boolean; coop?: boolean; club?: boolean; shared_board?: boolean }[];
  // 일시 중지한 게시판은 더 수집하지 않으니 기준 시각에서 뺀다.
  const successes = sourceRows.filter((source) => !PAUSED_SOURCES.has(source.id))
    .map((source) => source.last_success_at).filter((v): v is string => Boolean(v));
  if (!successes.length) return null;
  // The oldest successful source prevents a failing board from looking freshly updated.
  const generatedAt = successes.reduce((a, b) => Date.parse(a) < Date.parse(b) ? a : b);
  const notices = [...new Map((noticeResult.data as unknown as NoticesFile['notices']).map((n) => [n.id, n])).values()];
  if (memo) {
    memo.downloaded = !reuse;
    memo.value = reuse ?? (signature && expectedRows === notices.length ? { signature, at, checked: now, notices } : null);
  }
  return { version: 1, generated_at: generatedAt,
    sources: sourceRows.map(({ id, name, url, external, coop, club, shared_board }) => ({ id, name, url, ...(external === true ? { external: true } : {}), ...(coop === true ? { coop: true } : {}), ...(club === true ? { club: true } : {}), ...(shared_board === true ? { shared_board: true } : {}) })),
    // 쪽 사이에 행이 끼어들어 경계 행이 두 번 올 수 있으니 id로 한 번만 남긴다(React key 중복 방지).
    notices };
}

/** 저장에만 남은 공지의 행을 받는다. 피드 범위와 구독 여부에 의존하지 않는다. */
export async function loadSavedNoticeDetails(client: SupabaseClient, ids: readonly string[], current: () => boolean): Promise<Notice[]> {
  const notices: Notice[] = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    if (!current()) throw new Error('계정이 바뀌었습니다');
    const { data, error } = await client.from('platform_notices').select(`${NOTICE_COLUMNS},expires_at`)
      .in('id', ids.slice(offset, offset + 50));
    if (error) throw error;
    notices.push(...(data as Notice[] ?? []));
  }
  return notices;
}

export async function loadPublicBody(client: SupabaseClient, sourceId: string, articleNo: string, signal?: AbortSignal, existing?: NoticeBody, onReady?: (body: NoticeBody) => void): Promise<NoticeBody | null> {
  if (signal?.aborted) return null;
  const id = `${sourceId}/${articleNo}`;
  // 신호가 있으면 쿼리 빌더에 달아 시간 초과나 계정 전환 때 요청 자체를 끊는다.
  const limited = <Q,>(query: Q): Q => (signal && typeof (query as { abortSignal?: unknown }).abortSignal === 'function'
    ? (query as unknown as { abortSignal(s: AbortSignal): Q }).abortSignal(signal) : query);
  // 본문은 RPC로만 읽는다(비공개 공고는 서버가 비워 보낸다).
  // 단건 RPC의 원문을 이미 표시했으면 첨부·이미지 정보만 골라 받는다.
  const query = client.rpc('get_notice_body', { p_id: id }).select(existing
    ? 'id,attachments,images,fetched_at,body_private'
    : 'id,body,body_html,attachments,images,fetched_at,body_private');
  const bodyPending = limited(query).maybeSingle();
  const ocrPending = Promise.resolve(limited(client.from('platform_notice_images').select('image_url,platform_ocr_cache(extracted_text)')
    .eq('notice_id', id).eq('status', 'ready')).limit(3)).catch(() => null);
  const bodyResult = await bodyPending;
  const { error } = bodyResult;
  const data = bodyResult.data as unknown as Pick<NoticeBody, 'id' | 'attachments' | 'images' | 'fetched_at' | 'body_private'>
    & Partial<Pick<NoticeBody, 'body' | 'body_html'>> | null;
  if (!error && data?.body_private) {
    return { version: 1, id: data.id, summary: null, body: null, body_html: null, body_private: true, body_status: 'ready',
      attachments: [], images: [], body_from_image: false, ocr_text: [], fetched_at: data.fetched_at };
  }
  if (error || !data || !data.fetched_at) return existing ?? null;
  const body: NoticeBody = { version: 1, id: data.id, summary: null, body: existing ? existing.body : data.body ?? null, body_html: existing ? existing.body_html : data.body_html,
    body_status: 'ready', attachments: data.attachments, images: data.images,
    body_from_image: false, ocr_text: [], fetched_at: data.fetched_at };
  // OCR is supplementary: paint the original text/images as soon as their own query finishes.
  if (!signal?.aborted) onReady?.(body);
  const ocrResult = await ocrPending;
  const rows = (ocrResult?.error ? [] : ocrResult?.data ?? []) as unknown as
    { image_url: string; platform_ocr_cache: { extracted_text?: unknown } | null }[];
  const images: unknown[] = Array.isArray(data.images) ? data.images : [];
  const ocrText = [...new Set(rows.filter((row) => images.includes(row.image_url))
    .map((row) => row.platform_ocr_cache?.extracted_text)
    .filter((text): text is string => typeof text === 'string' && !!text.trim())
    .map((text) => text.slice(0, 100_000)))];
  return { ...body, ocr_text: ocrText };
}
