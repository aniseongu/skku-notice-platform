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

/** 계정에 저장된 게시판 순서. 열이 아직 없으면(마이그레이션 전) 조용히 null을 돌려준다. */
export async function loadBoardOrderPreference(client: SupabaseClient, userId: string): Promise<{ available: boolean; order: string[] }> {
  const { data, error } = await client.from('user_preferences').select('board_order').eq('user_id', userId).maybeSingle();
  if (error) return { available: false, order: [] };
  return { available: true, order: parseBoardOrder(data?.board_order) };
}

export async function saveBoardOrderPreference(client: SupabaseClient, userId: string, order: string[]): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, board_order: order }, { onConflict: 'user_id' });
  if (error) throw error;
}

/** 계정에 저장된 저장 목록 순서. 열이 아직 없으면(마이그레이션 전) available이 false다. */
export async function loadSavedOrderPreference(client: SupabaseClient, userId: string): Promise<{ available: boolean; order: string[] }> {
  const { data, error } = await client.from('user_preferences').select('saved_order').eq('user_id', userId).maybeSingle();
  if (error) {
    if ((error as { code?: unknown }).code === '42703') return { available: false, order: [] };   // 열 없음(마이그레이션 전)만 '없음'이다
    throw error;   // 그 밖은 일시 오류라 다음 갱신에서 다시 읽는다
  }
  return { available: true, order: parseSavedOrder(data?.saved_order) };
}

export async function saveSavedOrderPreference(client: SupabaseClient, userId: string, order: string[]): Promise<void> {
  const { error } = await client.from('user_preferences').upsert({ user_id: userId, saved_order: order }, { onConflict: 'user_id' });
  if (error) throw error;
}

/** 내 질문에 답이 달리면 알릴지. 열이 아직 없으면(마이그레이션 전) null이라 스위치를 숨긴다. 행이 없으면 기본값(켜짐). */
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
