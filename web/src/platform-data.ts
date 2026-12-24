import type { SupabaseClient } from '@supabase/supabase-js';
import type { Notice, NoticeBody, NoticesFile } from './data';
import { PAUSED_SOURCES } from './notice-scope.ts';
import { readAllRows } from './paged-rows.ts';

// 로그인한 사용자만 읽는다(공지 표는 authenticated 전용). 개인 설정과 개인 응답은 오프라인 캐시에 넣지 않는다.
const NOTICE_COLUMNS = 'id,source_id,article_no,title,category,url,posted_on,pinned,deadline,first_seen,changed_at,change_kind,previous_title,dup_key,dup_text_key';

/** 전체 조회가 끝나기 전에 먼저 보여 줄 최신 공지. 전체 조회와 같은 열·같은 정렬에서 위쪽만 읽는다. */
export const LATEST_ROWS = 120;
export async function loadLatestNotices(client: SupabaseClient, limit = LATEST_ROWS): Promise<Notice[] | null> {
  const read = (columns: string) => client.from('platform_notices').select(columns)
    .order('posted_on', { ascending: false }).order('first_seen', { ascending: false }).order('id', { ascending: false }).limit(limit);
  const withExpiry = await read(`${NOTICE_COLUMNS},expires_at`);
  const result = withExpiry.error ? await read(NOTICE_COLUMNS) : withExpiry;
  return result.error ? null : (result.data as unknown as Notice[] | null);
}

/** 5분마다·탭 복귀 때 공지 1000여 행을 통째로 다시 받지 않게 하는 기억. 서버의 notice_feed_signature(공지 개수와 가장 늦은 변경 시각)가
 * 그대로이고 15분이 안 지났으면 직전 공지 목록을 쓴다. 출처 목록(작고 기준 시각이 들어 있다)은 항상 새로 읽는다. 공지 표는 계정별 내용이 없어 계정과 무관하다. */
export interface FeedMemo { signature: string; at: number; notices: NoticesFile['notices'] }
export const FEED_MEMO_MS = 15 * 60_000;
export const feedMemoFresh = (memo: { value: FeedMemo | null } | undefined, now = Date.now()): boolean => !!memo?.value && now >= memo.value.at && now - memo.value.at < FEED_MEMO_MS;

/** 서명을 못 읽으면(함수가 아직 없는 DB 등) null이라 기억을 쓰지 않고 전체를 읽는다. */
export async function readFeedSignature(client: SupabaseClient): Promise<string | null> {
  const { data, error } = await client.rpc('notice_feed_signature');
  const row = (Array.isArray(data) ? data[0] : data) as { total?: unknown; latest?: unknown } | null | undefined;
  if (error || !row || (typeof row.total !== 'number' && typeof row.total !== 'string')) return null;
  return `${row.total}|${typeof row.latest === 'string' ? row.latest : ''}`;
}

export async function loadPublicFeed(client: SupabaseClient, memo?: { value: FeedMemo | null }, now = Date.now()): Promise<NoticesFile | null> {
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
  const readNotices = async () => {
    // 같은 날짜 안의 순서를 원본(alert)처럼 (게시일, 처음 본 시각, 번호) 내림차순으로 고정한다. 정렬은 게시일만 보므로 이 입력 순서가 그대로 남는다.
    // 1000개(서버 최대 행 수)씩 나눠 끝까지 읽는다. 최신 1000개만 읽으면 게시일이 오래됐지만 마감이 남은 글이 빠진다.
    const read = (columns: string) => readAllRows((from, to) => client.from('platform_notices').select(columns)
      .order('posted_on', { ascending: false }).order('first_seen', { ascending: false }).order('id', { ascending: false }).range(from, to));
    const withExpiry = await read(`${NOTICE_COLUMNS},expires_at`);
    return withExpiry.error ? read(NOTICE_COLUMNS) : withExpiry;
  };
  // 서명은 공지 조회보다 먼저 읽는다(그 사이 바뀐 공지는 다음 서명 비교에서 걸린다). 기억이 있으면 서명과 출처를 함께 읽는다.
  const known = feedMemoFresh(memo, now) ? memo!.value : null;
  let signature: string | null = null;
  let sourcesRead: Awaited<ReturnType<typeof readSources>> | undefined;
  if (memo && known) [signature, sourcesRead] = await Promise.all([readFeedSignature(client), readSources()]);
  else if (memo) signature = await readFeedSignature(client);
  const reuse = !!known && !!signature && signature === known.signature && !!sourcesRead && !sourcesRead.error;
  const [sourceResult, noticeResult] = reuse
    ? [sourcesRead!, { data: known!.notices as unknown[], error: null as unknown }]
    : await Promise.all([sourcesRead ?? readSources(), readNotices()]);
  if (sourceResult.error || noticeResult.error || !sourceResult.data?.length || !noticeResult.data?.length) return null;
  const sourceRows = sourceResult.data as unknown as { id: string; name: string; url: string; last_success_at: string | null; external?: boolean; coop?: boolean; club?: boolean; shared_board?: boolean }[];
  // 일시 중지한 게시판은 더 수집하지 않으니 기준 시각에서 뺀다.
  const successes = sourceRows.filter((source) => !PAUSED_SOURCES.has(source.id))
    .map((source) => source.last_success_at).filter((v): v is string => Boolean(v));
  if (!successes.length) return null;
  // The oldest successful source prevents a failing board from looking freshly updated.
  const generatedAt = successes.reduce((a, b) => Date.parse(a) < Date.parse(b) ? a : b);
  const notices = [...new Map((noticeResult.data as unknown as NoticesFile['notices']).map((n) => [n.id, n])).values()];
  if (memo) memo.value = signature ? { signature, at: reuse ? known!.at : now, notices } : null;
  return { version: 1, generated_at: generatedAt,
    sources: sourceRows.map(({ id, name, url, external, coop, club, shared_board }) => ({ id, name, url, ...(external === true ? { external: true } : {}), ...(coop === true ? { coop: true } : {}), ...(club === true ? { club: true } : {}), ...(shared_board === true ? { shared_board: true } : {}) })),
    // 쪽 사이에 행이 끼어들어 경계 행이 두 번 올 수 있으니 id로 한 번만 남긴다(React key 중복 방지).
    notices };
}

/** 저장에만 남은 공지의 행을 받는다. 피드 범위와 구독 여부에 의존하지 않는다. */
export async function loadSavedNoticeDetails(client: SupabaseClient, ids: readonly string[], current: () => boolean): Promise<Notice[]> {
  const notices: Notice[] = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    if (!current()) throw new Error('계정이 바뀌었어요');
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
