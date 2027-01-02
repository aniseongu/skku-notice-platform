import { get, set, del, update } from 'idb-keyval';
import type { FeedMemo } from './platform-data.ts';
import type { Notice, Source } from './data.ts';
import type { MyJudgment } from './my-notices.ts';
import type { MyNoticeInfo, MyTranslationTitle } from './byok.ts';
import type { GraduationStatuses } from './graduation-assessment.ts';

type Store = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; del(key: string): Promise<void> };
const defaultStore: Store = { get, set, del };
export interface ListCache {
  generatedAt: string; sources: Source[]; notices: Notice[]; subscriptions: string[]; keywords: string[]; boardOrder: string[];
  deadlines: Map<string, Pick<MyNoticeInfo, 'deadline' | 'deadlineKind'>>;
  judgments: Map<string, MyJudgment>; interests: Map<string, string[]>;
  translations: Map<string, MyTranslationTitle>; graduation: Map<string, GraduationStatuses>;
  /** 서버가 정한 AI 대기 공지 집합과 받은 시각. 옛 캐시에는 없다(null). 첫 화면이 최종 화면과 같은 공지를 숨기려고 함께 저장한다. */
  aiWaiting?: { ids: Set<string>; at: number } | null;
}
const key = (userId: string) => `list-cache:v1:${userId}`;
const noticeFields = ['id', 'source_id', 'article_no', 'title', 'category', 'url', 'posted_on', 'pinned', 'deadline', 'expires_at', 'first_seen', 'dup_key', 'dup_text_key', 'title_ko', 'deadline_kind', 'changed_at', 'change_kind', 'previous_title'] as const;
function pick<T>(value: T, fields: readonly string[]): T {
  return Object.fromEntries(fields.filter((field) => Object.prototype.hasOwnProperty.call(value, field)).map((field) => [field, (value as Record<string, unknown>)[field]])) as T;
}
// 개인 설정을 담는 1,000건 미리보기와 달리, 서명 대조에는 누락 없는 공지 목록이 필요하다.
const feedKey = (userId: string) => `notice-feed:v2:${userId}`;
export async function saveFeedMemo(userId: string, memo: FeedMemo, store: Store = defaultStore): Promise<void> {
  try {
    await store.set(feedKey(userId), { signature: memo.signature, at: memo.at, checked: memo.checked ?? memo.at, notices: memo.notices.map(n => pick(n, noticeFields)) });
    await store.del(`notice-feed:v1:${userId}`);   // 옛 형식(필수 열을 확인하지 않던 기록)은 치운다
  } catch { /* 저장 공간이 부족하면 다음 접속 때 다시 읽는다. */ }
}
export async function loadFeedMemo(userId: string, store: Store = defaultStore): Promise<FeedMemo | null> {
  try {
    const memo = await store.get(feedKey(userId)) as FeedMemo | undefined;
    if (!memo || !Number.isFinite(memo.at) || typeof memo.signature !== 'string' || !Array.isArray(memo.notices)
      || memo.notices.length !== Number(memo.signature.split('|')[0])
      || !memo.notices.every(n => typeof n?.id === 'string' && typeof n.source_id === 'string' && typeof n.title === 'string' && typeof n.url === 'string')
      || new Set(memo.notices.map(n => n.id)).size !== memo.notices.length) return null;
    return memo;
  } catch { return null; }
}
export async function saveListCache(userId: string, data: ListCache, store: Store = defaultStore): Promise<void> {
  try {
    const notices = data.notices.slice(0, 1000).map((n) => pick(n, noticeFields));
    const ids = new Set(notices.map((n) => n.id));
    const entries = <T, U>(map: Map<string, T>, select: (value: T) => U) => Array.from(map).filter(([id]) => ids.has(id)).map(([id, value]) => [id, select(value)]);
    await store.set(key(userId), { version: 1, generatedAt: data.generatedAt, sources: data.sources.map((s) => pick(s, ['id', 'name', 'url', 'external', 'coop', 'club', 'shared_board'])), notices,
      subscriptions: [...data.subscriptions], keywords: [...data.keywords], boardOrder: [...data.boardOrder],
      deadlines: entries(data.deadlines, (v) => pick(v, ['deadline', 'deadlineKind'])),
      judgments: entries(data.judgments, (v) => pick(v, ['verdict', 'reason', 'model', 'deadline', 'deadlineKind'])),
      interests: entries(data.interests, (v) => [...v]), translations: entries(data.translations, (v) => pick(v, ['title'])),
      aiWaiting: data.aiWaiting ? { ids: [...data.aiWaiting.ids].filter((id) => ids.has(id)), at: data.aiWaiting.at } : null,
      graduation: entries(data.graduation, (v) => ({ dept: v.dept, p3: v.p3, ...(v.period ? { period: pick(v.period, ['start', 'end', 'days']) } : {}) })) });
  } catch { /* IndexedDB is optional. */ }
}
function parseAiWaiting(value: unknown): { ids: Set<string>; at: number } | null {
  const v = value as { ids?: unknown; at?: unknown } | null | undefined;
  if (!v || !Array.isArray(v.ids) || typeof v.at !== 'number') return null;
  return { ids: new Set(v.ids.filter((id): id is string => typeof id === 'string')), at: v.at };
}
export async function loadListCache(userId: string, store: Store = defaultStore): Promise<ListCache | null> {
  try {
    const value = await store.get(key(userId)) as Record<string, unknown> | undefined;
    if (!value || value.version !== 1 || typeof value.generatedAt !== 'string' || !['sources', 'notices', 'subscriptions', 'keywords', 'boardOrder', 'deadlines', 'judgments', 'interests', 'translations', 'graduation'].every((field) => Array.isArray(value[field]))) return null;
    return { ...value, deadlines: new Map(value.deadlines as never), judgments: new Map(value.judgments as never), interests: new Map(value.interests as never), translations: new Map(value.translations as never), graduation: new Map(value.graduation as never),
      aiWaiting: parseAiWaiting(value.aiWaiting) } as unknown as ListCache;
  } catch { return null; }
}
export async function clearListCache(userId: string, store: Store = defaultStore): Promise<void> {
  try { await Promise.all([store.del(key(userId)), store.del(feedKey(userId)), store.del(`notice-feed:v1:${userId}`)]); } catch { /* IndexedDB is optional. */ }
}

/** A settings change can finish before the full feed arrives. Preserve the rest of its snapshot. */
export async function patchListSubscriptions(userId: string, subscriptions: string[]): Promise<void> {
  try {
    await update<Record<string, unknown> | undefined>(key(userId), cached =>
      cached?.version === 1 ? { ...cached, subscriptions: [...subscriptions] } : cached);
  } catch { /* IndexedDB is optional. */ }
}
