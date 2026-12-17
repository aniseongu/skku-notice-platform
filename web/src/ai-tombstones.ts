import type { SupabaseClient } from '@supabase/supabase-js';
import type { DeltaRow } from './delta-sync.ts';
import { readAllRows } from './paged-rows.ts';

/** 변경분 동기화에서 "지워진 행"을 알려 주는 서버의 삭제 표지(user_notice_ai_tombstones, RxDB의 _deleted·PowerSync의 삭제 기록과 같은 생각). */
export async function loadTombstones(client: SupabaseClient, userId: string, kind: 'judgment' | 'graduation', since: string): Promise<{ id: string; at: string }[]> {
  const { data, error } = await readAllRows<Record<string, unknown>>((from, to) => client.from('user_notice_ai_tombstones')
    .select('notice_id,deleted_at').eq('user_id', userId).eq('kind', kind).gt('deleted_at', since)
    .order('deleted_at', { ascending: true }).order('notice_id', { ascending: true }).range(from, to));
  if (error) throw error;
  return data.filter((row) => typeof row.notice_id === 'string' && typeof row.deleted_at === 'string').map((row) => ({ id: row.notice_id as string, at: row.deleted_at as string }));
}

/** 변경된 행과 삭제 표지를 한 목록으로 합친다. 같은 공지에서 삭제가 행의 updated_at과 같거나 나중일 때 삭제가 이긴다
 * (지웠다가 다시 만든 행은 행이 이긴다). 합친 결과의 updatedAt은 둘 중 늦은 시각이라 커서가 삭제 표지도 넘어간다. */
export function mergeTombstones<T>(rows: DeltaRow<T>[], tombstones: readonly { id: string; at: string }[]): DeltaRow<T>[] {
  const out = new Map(rows.map((row) => [row.id, row]));
  for (const tomb of tombstones) {
    const current = out.get(tomb.id);
    const rowTime = current?.updatedAt ? Date.parse(current.updatedAt) : NaN;
    if (!current || Number.isNaN(rowTime) || Date.parse(tomb.at) >= rowTime) out.set(tomb.id, { id: tomb.id, updatedAt: tomb.at, value: null });
  }
  return [...out.values()];
}
