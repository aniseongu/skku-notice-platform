import { createStore, get, promisifyRequest } from 'idb-keyval';
import type { Notice, NoticeBody } from './data.ts';
import { isPrivateBody } from './notice-scope.ts';

type NoticeVersion = Pick<Notice, 'id' | 'changed_at'>;
type Entry = { version: 1; changedAt: string | null; savedAt: number; body: NoticeBody };
type IndexEntry = { id: string; savedAt: number };
type Mutation = { put?: [string, unknown][]; remove?: string[] };
export interface BodyCacheStore {
  get(key: string): Promise<unknown>;
  /** Reads and writes the small index and one body in a single transaction. */
  mutate(indexKey: string, bodyKey: string | null, change: (index: unknown, body: unknown) => Mutation): Promise<void>;
}
const database = createStore('skku-notice-body-cache', 'bodies');
const defaultStore: BodyCacheStore = {
  get: (key) => get(key, database),
  mutate: (indexKey, bodyKey, change) => database('readwrite', (store) => {
    const completed = promisifyRequest(store.transaction);
    const indexRequest = store.get(indexKey);
    const bodyRequest = bodyKey === null ? null : store.get(bodyKey);
    let waiting = bodyRequest ? 2 : 1;
    const ready = () => {
      if (--waiting) return;
      try {
        const mutation = change(indexRequest.result, bodyRequest?.result);
        for (const key of mutation.remove ?? []) store.delete(key);
        for (const [key, value] of mutation.put ?? []) store.put(value, key);
      } catch {
        // 화면을 떠나는 동안 이미 끝난 트랜잭션은 다시 중단할 수 없다.
        try { store.transaction.abort(); } catch (error) {
          if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error;
        }
      }
    };
    indexRequest.onsuccess = ready;
    if (bodyRequest) bodyRequest.onsuccess = ready;
    return completed;
  }),
};
const TTL = 30 * 60 * 1000;
const MAX_ENTRIES = 40;
const MAX_BYTES = 512 * 1024;
const epochs = new Map<string, number>();
const prefix = (userId: string) => `body-cache:v1:${encodeURIComponent(userId)}:`;
const indexKey = (userId: string) => `${prefix(userId)}index`;
const bodyKey = (userId: string, id: string) => `${prefix(userId)}body:${encodeURIComponent(id)}`;
const validUser = (userId: string) => typeof userId === 'string' && userId.trim().length > 0;
const fresh = (savedAt: number, now: number) => Number.isFinite(savedAt) && savedAt <= now && now - savedAt < TTL;
const timestamp = (body: NoticeBody) => body.fetched_at === null ? -Infinity : Date.parse(body.fetched_at);

/** Keep the newest body snapshot on screen; OCR may arrive after its original text. */
export function mergeBodySnapshot(previous: NoticeBody | null | undefined, incoming: NoticeBody): NoticeBody {
  if (!previous || incoming.body_private) return incoming;
  const oldAt = timestamp(previous), newAt = timestamp(incoming);
  if (Number.isFinite(oldAt) && (!Number.isFinite(newAt) || oldAt > newAt)) return previous;
  const same = Number.isFinite(oldAt) && oldAt === newAt && previous.body === incoming.body
    && previous.body_html === incoming.body_html && JSON.stringify(previous.images ?? []) === JSON.stringify(incoming.images ?? []);
  if (same && previous.ocr_text?.length && !incoming.ocr_text?.length) return { ...incoming, ocr_text: previous.ocr_text };
  return incoming;
}

function bodyValue(value: unknown, id: string): NoticeBody | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as NoticeBody;
  if (isPrivateBody(id) || body.body_private || body.id !== id || typeof body.version !== 'number' || !Array.isArray(body.attachments)
    || (body.body_status !== undefined && body.body_status !== 'ready')
    || (body.fetched_at !== null && (typeof body.fetched_at !== 'string' || !Number.isFinite(Date.parse(body.fetched_at))))) return null;
  if (!(typeof body.body === 'string' && body.body.trim()) && !(typeof body.body_html === 'string' && body.body_html.trim())
    && !body.images?.some((url) => typeof url === 'string' && url.trim())) return null;
  // Persist only public body fields; do not carry arbitrary response properties into storage.
  const result: NoticeBody = {
    version: body.version, id, summary: typeof body.summary === 'string' ? body.summary : null,
    body: typeof body.body === 'string' ? body.body : null,
    attachments: body.attachments.filter((a) => a && typeof a.name === 'string' && typeof a.url === 'string')
      .map((a) => ({ name: a.name, url: a.url, ...(typeof a.type === 'string' ? { type: a.type } : {}), ...(typeof a.size === 'string' || a.size === null ? { size: a.size } : {}) })),
    fetched_at: body.fetched_at,
  };
  if (body.body_status === 'ready') result.body_status = 'ready';
  if (['ready', 'failed', 'pending'].includes(body.summary_status ?? '')) result.summary_status = body.summary_status;
  if (typeof body.body_html === 'string') result.body_html = body.body_html;
  if (Array.isArray(body.images)) result.images = body.images.filter((v): v is string => typeof v === 'string');
  if (Array.isArray(body.ocr_text)) result.ocr_text = body.ocr_text.filter((v): v is string => typeof v === 'string');
  if (typeof body.body_from_image === 'boolean') result.body_from_image = body.body_from_image;
  if (body.translation && typeof body.translation.title === 'string' && typeof body.translation.body === 'string') {
    result.translation = { title: body.translation.title, body: body.translation.body,
      ...(typeof body.translation.model === 'string' ? { model: body.translation.model } : {}) };
  }
  return new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_BYTES ? result : null;
}
function entryValue(value: unknown): Entry | null {
  const entry = value as Entry | null;
  return entry && entry.version === 1 && typeof entry.savedAt === 'number'
    && (entry.changedAt === null || typeof entry.changedAt === 'string') && entry.body ? entry : null;
}
function indexValue(value: unknown): IndexEntry[] {
  return Array.isArray(value) ? value.filter((item): item is IndexEntry => item && typeof item.id === 'string' && typeof item.savedAt === 'number') : [];
}

export async function loadBodyCache(userId: string, notice: NoticeVersion, current: () => boolean, store: BodyCacheStore = defaultStore): Promise<NoticeBody | null> {
  if (!validUser(userId) || !notice.id || !current()) return null;
  const epoch = epochs.get(userId);
  try {
    const value = entryValue(await store.get(bodyKey(userId, notice.id)));
    if (!current() || epochs.get(userId) !== epoch || !value || !fresh(value.savedAt, Date.now())
      || value.changedAt !== (notice.changed_at ?? null)) return null;
    return bodyValue(value.body, notice.id);
  } catch { return null; } // IndexedDB is optional (private browsing, quota, blocked storage).
}

export async function saveBodyCache(userId: string, notice: NoticeVersion, body: NoticeBody, current: () => boolean, store: BodyCacheStore = defaultStore): Promise<void> {
  if (!validUser(userId) || !notice.id || !current()) return;
  const epoch = epochs.get(userId);
  try {
    const value = bodyValue(body, notice.id);
    if (!value) return;
    await store.mutate(indexKey(userId), bodyKey(userId, notice.id), (index, previous) => {
      if (!current() || epochs.get(userId) !== epoch) return {};
      const now = Date.now();
      const old = entryValue(previous);
      // A slower response must never replace a newer server snapshot, including across tabs.
      if (old && timestamp(old.body) > timestamp(value)) return {};
      const snapshot = old?.changedAt === (notice.changed_at ?? null) ? mergeBodySnapshot(old.body, value) : value;
      const entries = indexValue(index);
      const retained = entries.filter((item) => item.id !== notice.id && fresh(item.savedAt, now)).slice(-(MAX_ENTRIES - 1));
      const retainedIds = new Set(retained.map((item) => item.id));
      const remove = entries.filter((item) => item.id !== notice.id && !retainedIds.has(item.id)).map((item) => bodyKey(userId, item.id));
      return { remove, put: [
        [indexKey(userId), [...retained, { id: notice.id, savedAt: now }]],
        [bodyKey(userId, notice.id), { version: 1, changedAt: notice.changed_at ?? null, savedAt: now, body: snapshot } satisfies Entry],
      ] };
    });
    if (!current() || epochs.get(userId) !== epoch) return;
  } catch { /* Cache failures must not block the network body. */ }
}

export async function clearBodyCache(userId: string, store: BodyCacheStore = defaultStore): Promise<void> {
  if (!validUser(userId)) return;
  epochs.set(userId, (epochs.get(userId) ?? 0) + 1);
  try {
    await store.mutate(indexKey(userId), null, (index) => ({
      remove: [indexKey(userId), ...indexValue(index).map((item) => bodyKey(userId, item.id))],
    }));
  } catch { /* Account keys stay isolated even when storage is unavailable. */ }
}
