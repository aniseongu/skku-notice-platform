import type { SupabaseClient } from '@supabase/supabase-js';
import { parseBoardOrder } from './board-order.ts';
import { parseSavedOrder } from './saved-notices.ts';

export function parseKeywords(input: string): string[] {
  const values = [...new Set(input.split(/[\n,]+/).map((word) => word.trim()).filter(Boolean))];
  if (values.length > 20 || values.some((word) => word.length > 80) || new TextEncoder().encode(values.join(',')).length > 2000) {
    throw new Error('키워드는 20개 이하, 각 80자 이하로 입력해 주세요.');
  }
  return values;
}

export async function loadKeywordsPreference(client: SupabaseClient, userId: string): Promise<string[] | null> {
  const { data, error } = await client.from('user_preferences').select('keywords').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (!Array.isArray(data.keywords) || !data.keywords.every((word: unknown) => typeof word === 'string')) throw new Error('Invalid preferences');
  return data.keywords;
}

export async function saveKeywordsPreference(client: SupabaseClient, userId: string, keywords: string[]): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, keywords }, { onConflict: 'user_id' });
  if (error) throw error;
}

/** 서버에서 읽은 순서. unset: 서버 값이 null(미설정)이다. tokens: 서버가 갱신 시각 토큰 열을 가지고 있다(없으면 옛 서버). */
export interface OrderRead { available: boolean; order: string[]; unset: boolean; token: string | null; tokens: boolean }

const ORDER_PARSE = { board: parseBoardOrder, saved: parseSavedOrder } as const;
const undefinedColumn = (error: unknown) => (error as { code?: unknown })?.code === '42703';

/** 순서와 그 토큰을 읽는다. 토큰 열이 없으면(운영 적용 전) 순서만 읽는 옛 방식으로 되돌아간다. 토큰은 정밀도를 잃지 않게 문자열 그대로 둔다. */
async function loadOrder(client: SupabaseClient, userId: string, kind: 'board' | 'saved', strict: boolean): Promise<OrderRead> {
  const column = `${kind}_order`;
  const parse = ORDER_PARSE[kind];
  const withToken = await client.from('user_preferences').select(`${column},${column}_updated_at`).eq('user_id', userId).maybeSingle();
  if (!withToken.error) {
    const row = withToken.data as Record<string, unknown> | null;
    const raw = row?.[column];
    const token = row?.[`${column}_updated_at`];
    return { available: true, order: parse(raw ?? null), unset: !Array.isArray(raw), token: typeof token === 'string' ? token : null, tokens: true };
  }
  if (!undefinedColumn(withToken.error)) {
    if (strict) throw withToken.error;
    return { available: false, order: [], unset: true, token: null, tokens: false };
  }
  const { data, error } = await client.from('user_preferences').select(column).eq('user_id', userId).maybeSingle();
  if (error) {
    if (undefinedColumn(error) || !strict) return { available: false, order: [], unset: true, token: null, tokens: false };
    throw error;
  }
  return { available: true, order: parse((data as Record<string, unknown> | null)?.[column] ?? null), unset: false, token: null, tokens: false };
}

export const loadBoardOrderPreference = (client: SupabaseClient, userId: string) => loadOrder(client, userId, 'board', false);
export const loadSavedOrderPreference = (client: SupabaseClient, userId: string) => loadOrder(client, userId, 'saved', true);

export async function saveBoardOrderPreference(client: SupabaseClient, userId: string, order: string[]): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, board_order: order }, { onConflict: 'user_id' });
  if (error) throw error;
}

export async function saveSavedOrderPreference(client: SupabaseClient, userId: string, order: string[]): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, saved_order: order }, { onConflict: 'user_id' });
  if (error) throw error;
}

/** 순서 쓰기 RPC가 서버에 없다(운영 적용 전). 이때는 옛 직접 쓰기로 되돌아간다. */
export class OrderRpcMissing extends Error {}
export interface OrderWriteResult { applied: boolean; order: string[]; token: string | null }

/** 비교 후 쓰기. expected는 내가 읽은 토큰(문자열 그대로, 없으면 null). 충돌(applied=false)이면 서버의 현재 값과 토큰을 돌려준다. */
export async function syncOrderPreference(client: SupabaseClient, kind: 'board' | 'saved', order: string[], expected: string | null): Promise<OrderWriteResult> {
  const { data, error } = await client.rpc('sync_preference_order', { p_kind: kind, p_order: order, p_expected_updated_at: expected });
  if (error) {
    const code = (error as { code?: unknown }).code, status = (error as { status?: unknown }).status;
    if (code === '42883' || code === 'PGRST202' || status === 404) throw new OrderRpcMissing();
    throw error;
  }
  const row = (Array.isArray(data) ? data[0] : data) as { applied?: unknown; order_value?: unknown; order_updated_at?: unknown } | null;
  if (!row || typeof row.applied !== 'boolean') throw new Error('순서 저장 응답이 올바르지 않습니다');
  return { applied: row.applied, order: ORDER_PARSE[kind](row.order_value ?? null), token: typeof row.order_updated_at === 'string' ? row.order_updated_at : null };
}

/** 내 댓글에 답글이 달리면 알릴지. 열이 아직 없으면(마이그레이션 전) null이라 스위치를 숨긴다. 행이 없으면 기본값(켜짐). */
export async function loadQuestionRepliesPreference(client: SupabaseClient, userId: string): Promise<boolean | null> {
  const { data, error } = await client.from('user_preferences').select('notify_question_replies').eq('user_id', userId).maybeSingle();
  if (error) {
    if ((error as { code?: unknown }).code === '42703') return null;
    throw error;
  }
  return typeof data?.notify_question_replies === 'boolean' ? data.notify_question_replies : true;
}

export async function saveQuestionRepliesPreference(client: SupabaseClient, userId: string, enabled: boolean): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, notify_question_replies: enabled }, { onConflict: 'user_id' });
  if (error) throw error;
}

/** 팀원 모집 소식(새 신청·승인·거절)을 알릴지. 열이 아직 없으면(마이그레이션 전) null이라 스위치를 숨긴다. 행이 없으면 기본값(켜짐). */
export async function loadTeamActivityPreference(client: SupabaseClient, userId: string): Promise<boolean | null> {
  const { data, error } = await client.from('user_preferences').select('notify_team_activity').eq('user_id', userId).maybeSingle();
  if (error) {
    if ((error as { code?: unknown }).code === '42703') return null;
    throw error;
  }
  return typeof data?.notify_team_activity === 'boolean' ? data.notify_team_activity : true;
}

export async function saveTeamActivityPreference(client: SupabaseClient, userId: string, enabled: boolean): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, notify_team_activity: enabled }, { onConflict: 'user_id' });
  if (error) throw error;
}

export type NotifyKind = 'school' | 'coop' | 'intern';
export type NotifyKinds = Record<NotifyKind, boolean>;
const NOTIFY_KIND_COLUMN: Record<NotifyKind, string> = { school: 'notify_school_notices', coop: 'notify_coop_notices', intern: 'notify_intern_notices' };

/** 받을 공지 종류(성균관대 공지·현장실습·인턴 공고) 스위치. 열이 아직 없으면(마이그레이션 전) null이라 구역을 숨긴다. 행이 없으면 모두 켜짐. */
export async function loadNotifyKindsPreference(client: SupabaseClient, userId: string): Promise<NotifyKinds | null> {
  const { data, error } = await client.from('user_preferences').select('notify_school_notices, notify_coop_notices, notify_intern_notices').eq('user_id', userId).maybeSingle();
  if (error) {
    if ((error as { code?: unknown }).code === '42703') return null;
    throw error;
  }
  const on = (value: unknown) => (typeof value === 'boolean' ? value : true);
  return { school: on(data?.notify_school_notices), coop: on(data?.notify_coop_notices), intern: on(data?.notify_intern_notices) };
}

export async function saveNotifyKindPreference(client: SupabaseClient, userId: string, kind: NotifyKind, enabled: boolean): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, [NOTIFY_KIND_COLUMN[kind]]: enabled }, { onConflict: 'user_id' });
  if (error) throw error;
}
