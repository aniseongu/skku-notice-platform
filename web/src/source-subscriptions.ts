import type { SupabaseClient } from '@supabase/supabase-js';

// RLS remains authoritative; the explicit owner filter also scopes each request.
export async function loadSubscriptions(client: SupabaseClient, userId: string): Promise<string[]> {
  const { data, error } = await client.from('user_source_subscriptions')
    .select('source_id').eq('user_id', userId).order('source_id');
  if (error) throw error;
  return (data ?? []).map((row) => row.source_id as string);
}

export async function setSubscription(client: SupabaseClient, userId: string, sourceId: string, enabled: boolean): Promise<void> {
  if (enabled) {
    const { error } = await client.from('user_source_subscriptions')
      .upsert({ user_id: userId, source_id: sourceId, ...(sourceId.startsWith('club-') ? { notifications_enabled: false } : {}) }, { onConflict: 'user_id,source_id', ignoreDuplicates: true });
    if (error) throw error;
  } else {
    const { error } = await client.from('user_source_subscriptions')
      .delete().eq('user_id', userId).eq('source_id', sourceId);
    if (error) throw error;
  }
}

/** 동아리·학회 게시판(club-*)의 알림 켜짐. 구독 행은 목록에 보이는 것이고, 알림은 이 값이 따로 정한다. 행이 몇 개 안 되는 작은 요청이다. */
export async function loadClubNotify(client: SupabaseClient, userId: string): Promise<Record<string, boolean>> {
  const { data, error } = await client.from('user_source_subscriptions')
    .select('source_id, notifications_enabled').eq('user_id', userId).like('source_id', 'club-%');
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((row) => [row.source_id as string, row.notifications_enabled !== false]));
}

export async function setSourceNotify(client: SupabaseClient, userId: string, sourceId: string, enabled: boolean): Promise<void> {
  const { error } = await client.from('user_source_subscriptions')
    .update({ notifications_enabled: enabled }).eq('user_id', userId).eq('source_id', sourceId);
  if (error) throw error;
}
