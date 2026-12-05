import type { SupabaseClient } from '@supabase/supabase-js';

export type BoardRequestState = {
  id: string; name: string; status: 'pending' | 'added' | 'review' | 'failed';
  source_id?: string | null; processed_at?: string | null;
};
export type BoardRequestResult = { status: 'ok'; id: string } | { status: 'limit' | 'error' };

export const BOARD_REQUEST_NOTICE_MS = 14 * 24 * 60 * 60 * 1000;
const seenThisPage = new Set<string>();
const seenKey = (userId: string, requestId: string) => `platform:board-request-seen:${userId}:${requestId}`;

export function unseenAddedBoardRequests(userId: string, rows: BoardRequestState[], now = Date.now()): BoardRequestState[] {
  return rows.filter((row) => {
    if (row.status !== 'added' || !row.source_id || !row.processed_at) return false;
    const age = now - Date.parse(row.processed_at);
    if (!(age >= 0 && age <= BOARD_REQUEST_NOTICE_MS)) return false;
    const key = seenKey(userId, row.id);
    try { return !seenThisPage.has(key) && localStorage.getItem(key) !== '1'; }
    catch { return false; }
  });
}

export function markBoardRequestsSeen(userId: string, rows: BoardRequestState[]): void {
  for (const row of rows) {
    const key = seenKey(userId, row.id);
    seenThisPage.add(key);
    try { localStorage.setItem(key, '1'); } catch { /* 이 페이지에서는 다시 띄우지 않는다. */ }
  }
}

async function matchesSession(client: SupabaseClient, userId: string): Promise<boolean> {
  const { data, error } = await client.auth.getSession();
  return !error && data.session?.user.id === userId;
}

export async function listBoardRequests(client: SupabaseClient | null, userId: string,
  notice?: { now: number; signal: AbortSignal },
): Promise<BoardRequestState[] | null> {
  if (!client || !await matchesSession(client, userId)) return null;
  const query = client.from('shared_board_requests').select('id,name,status,source_id,processed_at').eq('user_id', userId);
  const { data, error } = await (notice ? query.eq('status', 'added').not('source_id', 'is', null)
    .gte('processed_at', new Date(notice.now - BOARD_REQUEST_NOTICE_MS).toISOString())
    .lte('processed_at', new Date(notice.now).toISOString())
    .order('processed_at', { ascending: false }).abortSignal(notice.signal)
    : query.order('created_at', { ascending: false }).limit(5));
  if (error || !await matchesSession(client, userId)) return null;
  return data as BoardRequestState[];
}

export async function submitBoardRequest(
  client: SupabaseClient | null, userId: string, name: string, url: string,
): Promise<BoardRequestResult> {
  if (!client || !await matchesSession(client, userId)) return { status: 'error' };
  const { data, error } = await client.rpc('submit_shared_board', {
    expected_user: userId, request_name: name, request_url: url,
  });
  if (!await matchesSession(client, userId)) return { status: 'error' };
  if (!error && typeof data === 'string') return { status: 'ok', id: data };
  return { status: error && /board_request_limit/.test(`${error.message} ${error.details ?? ''}`) ? 'limit' : 'error' };
}
