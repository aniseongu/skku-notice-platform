// 공통 공지 형식과 화면에서 쓰는 날짜와 분류 계산.
import { authClient } from './auth';
import { feedMemoFresh, loadLatestNotices, loadPublicBody, loadPublicFeed, type FeedMemo } from './platform-data';
const feedMemo: { value: FeedMemo | null } = { value: null };
/** 직접 새로고침이나 계정 바뀜 때: 다음 공지 조회는 기억을 쓰지 않고 새로 받는다. */
export function forgetFeedMemo(): void { feedMemo.value = null; }
/** 공지 목록 기억을 쓸 수 있는 동안(15분)이면 true. 이때는 최신 120행을 먼저 받는 조회도 건너뛴다(어차피 기억이 맞으면 전체 조회가 없다). */
export const feedMemoUsable = (): boolean => feedMemoFresh(feedMemo);

// external: 외부 인턴 공고(링커리어, 자소설닷컴, D-026). 성대 공지 탭에는 넣지 않는다.
// club: 동아리·학회 모집 게시판(모집 글). 성대 공지가 아닌 동아리·학회 탭에만 보인다.
// coop: 톨게이트 현장실습(학교 로그인이 필요한 공고). external이기도 하며 인턴 공고 탭이 아닌 현장실습 탭에 보인다.
export interface Source { id: string; name: string; url: string; external?: boolean; coop?: boolean; club?: boolean; shared_board?: boolean }

export interface Notice {
  id: string;
  source_id: string;
  article_no: string;
  title: string;
  category: string | null;
  url: string;
  posted_on: string;
  pinned: boolean;
  deadline: string | null;
  // 이 시각이 지나면 어느 목록에서도 보이지 않는다(서버가 나중에 지운다). 없으면 기존 동작.
  expires_at?: string | null;
  first_seen: string | null;
  // 같은 공지를 여러 게시판에 올렸는지 알아보는 서버의 열쇠(제목, 학교 글은 본문 앞부분 포함). 없으면 합치지 않는다.
  dup_key?: string | null;
  // 본문이 사진뿐인 글의 그림 글자(OCR)로 만든 열쇠. 제목이 달라도 이 열쇠가 같으면 같은 공지다.
  dup_text_key?: string | null;
  // 영어 공지를 Gemini가 옮긴 제목(추가 필드). 없으면 원문 제목을 쓴다.
  title_ko?: string | null;
  // 제목에 마감이 없을 때 Gemini가 본문에서 읽은 날짜의 종류(추가 필드, D-023). 없으면 마감.
  deadline_kind?: '마감' | '일정';
  // 학교가 글을 고친 때와 종류(추가 필드, D-025). 제목이 바뀌었으면 바뀌기 전 제목.
  changed_at?: string | null;
  change_kind?: '제목' | '본문' | null;
  previous_title?: string | null;
}

export type Verdict = 'relevant' | 'maybe' | 'not_relevant';

export interface Judgement {
  rule_name: string | null;
  priority: 'high' | 'default' | 'low' | null;
  reasons: string[];
  // interests: D-010에 추가된 필드(서버의 관심 키워드 글자 매칭, ai.interests는 Gemini가 뜻으로 맞춘 것). 없을 수 있다.
  interests?: string[];
  ai: { verdict: Verdict; reason: string; model: string; interests?: string[] } | null;
  notified: boolean;
}

// D-013: 글별 본문 파일(site/api/v1/notices/<게시판>/<글번호>.json). 아직 안 받은 글은 파일이 없다.
export interface NoticeBody {
  version: number;
  id: string;
  summary: string | null;
  summary_status?: 'ready' | 'failed' | 'pending';
  body: string | null;
  /** 본문을 화면에 주지 않는 공고. 원문 안내 한 줄만 보인다. */
  body_private?: boolean;
  body_status?: 'pending' | 'retrying' | 'unavailable' | 'ready';
  // type, size는 D-016에 추가된 필드(형식, 크기 글자). 없을 수 있다. 첨부는 학교 다운로드 주소로 바로 받는다.
  attachments: { name: string; url: string; type?: string; size?: string | null }[];
  // 서버가 nh3로 정제한 본문 HTML(D-016). 없으면 글자 본문(body)을 그린다.
  body_html?: string | null;
  // 본문 영역 안 그림 주소(본문이 그림으로만 올라온 글이 있다). 없을 수 있다.
  images?: string[];
  // Shared OCR is supplemental and may contain recognition errors.
  ocr_text?: string[];
  // 그림에서 기계가 읽어 옮긴 본문인지(D-014, D-015). 틀릴 수 있어 화면에 밝힌다.
  body_from_image?: boolean;
  // 영어 공지의 한국어 번역(translate.py). 원문은 body, body_html 그대로 있다.
  translation?: { title: string; body: string; model?: string } | null;
  fetched_at: string | null;
}

export async function fetchBody(notice: Notice, signal?: AbortSignal, onReady?: (body: NoticeBody) => void): Promise<NoticeBody | null> {
  // 주소에 들어가는 값은 형식을 확인한 뒤에만 쓴다.
  if (!/^[\w-]+$/.test(notice.source_id) || !/^\d+$/.test(notice.article_no)) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return null;
    try {
      const body = authClient && !(import.meta.env.DEV && requested)
        ? await loadPublicBody(authClient, notice.source_id, notice.article_no, signal, undefined, onReady)
        : await fetchJson<NoticeBody>(`notices/${notice.source_id}/${notice.article_no}.json`, true, signal);
      if (body) return body;
    } catch { /* 일시적인 네트워크 오류는 한 번 더 확인한다. */ }
    if (attempt === 0) await abortableDelay(800, signal);
  }
  return null;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { window.clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = window.setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export interface NoticesFile { version: number; generated_at: string; sources: Source[]; notices: Notice[] }
export interface MatchedFile { version: number; generated_at: string; items: Record<string, Judgement> }

// 개발 서버에서만 ?api=sample/api/v1 로 예시 데이터를 본다. 배포본은 항상 같은 출처의 api/v1만 읽는다
// (주소 인자로 남의 JSON을 읽게 하면 그 안의 링크로 스크립트를 심을 수 있다).
// 앱이 주소를 바꿔 ?api가 사라져도 새로고침이 같은 예시 데이터를 보도록 개발 서버에서는 세션에 기억한다(배포본에는 없다).
const devApi = (): string | null => {
  const fromUrl = new URLSearchParams(location.search).get('api');
  try {
    if (fromUrl) sessionStorage.setItem('dev-api', fromUrl);
    return fromUrl ?? sessionStorage.getItem('dev-api');
  } catch { return fromUrl; }
};
const requested = import.meta.env.DEV ? devApi() : null;
const API = import.meta.env.DEV && requested && /^[\w-]+(\/[\w-]+)*$/.test(requested) ? requested : 'api/v1';

// 원문 링크는 http, https만 연다. javascript: 같은 주소는 막는다.
export function safeUrl(url: string): string {
  try {
    const parsed = new URL(url, location.href);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '#';
  } catch {
    return '#';
  }
}

export { noticeKind, isExpired, PAUSED_SOURCES, type NoticeKind } from './notice-scope';

export async function fetchJson<T>(name: string, optional = false, signal?: AbortSignal): Promise<T | null> {
  // 로그인 설정이 있으면 공지는 로그인한 사용자의 DB에서만 읽는다. 공개 스냅샷으로 대신하지 않는다.
  if (authClient && !(import.meta.env.DEV && requested)) {
    const match = /^notices\/([\w-]+)\/(\d+)\.json$/.exec(name);
    const live = name === 'notices.json' ? await loadPublicFeed(authClient, feedMemo)
      : match ? await loadPublicBody(authClient, match[1], match[2], signal) : null;
    if (live) return live as T;
    if (optional) return null;
    throw new Error(`${name}: 읽지 못했어요`);
  }
  const response = await fetch(`${API}/${name}`, { cache: 'no-cache', signal });
  if (optional && response.status === 404) return null;
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** 로그인한 DB 경로일 때만 최신 공지 일부를 먼저 읽는다(개발용 api 주소나 공개 스냅샷에서는 null). */
export async function fetchLatestNotices(): Promise<Notice[] | null> {
  if (!authClient || (import.meta.env.DEV && requested)) return null;
  return loadLatestNotices(authClient);
}

export const VERDICT_LABEL: Record<Verdict, string> = { relevant: '해당', maybe: '확인 필요', not_relevant: '해당 없음' };

export const boardName = (source: Source | undefined, fallback: string) => (source?.name ?? fallback).replace(/\s*공지$/, '');

// 학교 제목 속 이모지(✅, ✨)는 표시할 때만 지운다(DESIGN 8절). 원문은 그대로다.
export const cleanTitle = (title: string) =>
  title.replace(/\p{Extended_Pictographic}\uFE0F?/gu, '').replace(/\(\s+~/g, '(~').replace(/\s+/g, ' ').trim();

// 관심 키워드 글자 매칭. 서버(src/skku_notice/interests.py)와 같은 규칙: 띄어쓰기로 나눈 낱말이 모두 들어 있으면 맞음,
// 띄어쓰기 무시, 비슷한 말 포함(docs/design/ux-rules.md 2-1절).
const squash = (text: string) => text.replace(/\s+/g, '').toLowerCase();

import { keywordMatchesNotice } from './keyword-match';
export function keywordMatches(keyword: string, text: string): boolean {
  // 낱말마다 따로 찾고(띄어쓰기 무시), 방학 낱말은 같은 뜻의 말로도 찾는다. 규칙은 keyword-match.ts와 DB의 keyword_in_text가 같다.
  return keywordMatchesNotice(keyword, text);
}

// 날짜 계산은 모두 한국 시간 기준 날짜(YYYY-MM-DD)로 한다.
const kstDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' });
const WEEKDAY = '일월화수목금토';

export const todayKst = () => kstDay.format(new Date());
/** ISO 시각의 한국 날짜(YYYY-MM-DD). */
export const kstDateOf = (iso: string) => kstDay.format(new Date(iso));
const toUtc = (day: string) => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d); };
export const dayDiff = (from: string, to: string) => Math.round((toUtc(to) - toUtc(from)) / 86_400_000);

export function koreanDate(day: string): string {
  const [, m, d] = day.split('-').map(Number);
  return `${m}월 ${d}일 (${WEEKDAY[new Date(toUtc(day)).getUTCDay()]})`;
}

export function postedGroup(day: string, today: string): string {
  const diff = dayDiff(day, today);
  if (diff <= 0) return '오늘';
  if (diff === 1) return '어제';
  return koreanDate(day);
}

export const deadlinePassed = (iso: string) => new Date(iso).getTime() < Date.now();
export const daysLeft = (iso: string, today: string) => dayDiff(today, kstDay.format(new Date(iso)));

export function deadlineGroup(iso: string, today: string): string {
  const days = daysLeft(iso, today);
  if (days <= 0) return '오늘 마감';
  if (days <= 3) return '3일 안';
  if (days <= 7) return '일주일 안';
  return '일주일 뒤';
}

export function deadlineText(iso: string, today: string): string {
  if (deadlinePassed(iso)) return '마감';
  const days = daysLeft(iso, today);
  return days <= 0 ? '오늘' : `D-${days}`;
}

export function deadlineDetail(iso: string): string {
  const date = new Date(iso);
  const day = kstDay.format(date);
  const time = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  return time === '23:59' ? koreanDate(day) : `${koreanDate(day)} ${time}`;
}

export type IconName = 'share' | 'check' | 'ginkgo' | 'coin' | 'briefcase' | 'calendar' | 'trophy' | 'book' | 'alarm'
  | 'search' | 'refresh' | 'list' | 'select-list' | 'list-filter' | 'user-check' | 'plus' | 'close' | 'back' | 'panel' | 'clip' | 'bookmark' | 'bookmark-on' | 'mail' | 'mail-open' | 'write';

// 분류 글자와 제목 단어로 아이콘을 고른다. 알림 아이콘(scripts/build_icons.py NOTIFY)과 같은 이름.
const CATEGORY_ICONS: [IconName, RegExp][] = [
  ['coin', /장학|등록금|학자금/],
  ['trophy', /공모전|해커톤|경진|대회|챌린지/],
  ['briefcase', /채용|인턴|취업|모집|현장실습|아르바이트|TA/],
  ['calendar', /행사|세미나|특강|설명회|콜로키움|성과공유회|만남/],
  ['book', /학사|수업|수강|계절|학점|졸업|시험/],
];

export function categoryIcon(notice: Notice): IconName {
  const text = `${notice.category ?? ''} ${notice.title}`;
  return CATEGORY_ICONS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'ginkgo';
}
