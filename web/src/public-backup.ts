// Supabase가 이용량 제한(402)으로 막힌 동안 보여 줄 공지 복사본. 누구나 볼 수 있는 학교 공지만 담은 정적 파일이다(scripts/public_backup.py).
// 평소에는 읽지 않는다. 사용자 데이터는 없다.
import type { NoticeBody, NoticesFile } from './data';
import { isNoticeId, publicRowToNotice, type PublicNotice } from './deeplink.ts';
import { isExpired, PAUSED_SOURCES } from './notice-scope.ts';

export const BACKUP_ORIGIN = 'https://skku-notice-backup.pages.dev';

async function read<T>(path: string, request: typeof fetch, signal?: AbortSignal): Promise<T | null> {
  const limit = AbortSignal.timeout(8_000);
  try {
    const response = await request(`${BACKUP_ORIGIN}/v1/${path}`, { credentials: 'omit', signal: signal ? AbortSignal.any([signal, limit]) : limit });
    return response.ok ? await response.json() as T : null;
  } catch { return null; }
}

export async function loadBackupFeed(request: typeof fetch = fetch): Promise<NoticesFile | null> {
  const feed = await read<NoticesFile>('notices.json', request);
  return feed?.version === 1 && Array.isArray(feed.notices) && feed.notices.length && Array.isArray(feed.sources) ? feed : null;
}

export async function loadBackupNotice(id: string, request: typeof fetch = fetch, signal?: AbortSignal): Promise<PublicNotice | null> {
  if (!isNoticeId(id)) return null;
  const row = await read<Parameters<typeof publicRowToNotice>[0] & { fetched_at?: string | null; expires_at?: string | null }>(`n/${id}.json`, request, signal);
  // 목록에서 빼는 글은 주소를 직접 열어도 보이지 않는다(복사본을 만든 뒤 마감된 현장실습 포함).
  if (row?.id !== id || PAUSED_SOURCES.has(row.source_id) || isExpired({ deadline: row.deadline, expires_at: row.expires_at }, { coop: row.coop })) return null;
  const found = publicRowToNotice(row);
  return { ...found, body: { ...found.body, fetched_at: row.fetched_at ?? found.body.fetched_at } };
}

export const loadBackupBody = async (id: string, signal?: AbortSignal): Promise<NoticeBody | null> =>
  (await loadBackupNotice(id, fetch, signal))?.body ?? null;
