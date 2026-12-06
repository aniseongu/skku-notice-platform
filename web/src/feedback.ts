// 앱 안 문의: 로그인한 계정이 짧은 글을 보낸다. 저장은 user_feedback 표(삽입 전용, 읽기는 운영자만).
import type { SupabaseClient } from '@supabase/supabase-js';

export type FeedbackKind = 'question' | 'bug' | 'idea';
export const FEEDBACK_KINDS: readonly (readonly [FeedbackKind, string])[] = [['question', '문의'], ['bug', '버그'], ['idea', '바라는 점']];
export const FEEDBACK_LIMIT = 500;
export type FeedbackResult = 'ok' | 'limit' | 'error';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** 보내기 전에 화면에서 거르는 규칙. 서버 표의 검사와 같은 기준이다. */
export function feedbackProblem(body: string, email: string): string | null {
  if (!body.trim()) return '내용을 적어 주세요';
  if (body.length > FEEDBACK_LIMIT) return `${FEEDBACK_LIMIT}자 이하로 적어 주세요`;
  const mail = email.trim();
  if (mail && (mail.length > 254 || !EMAIL.test(mail))) return '메일 주소를 다시 확인해 주세요';
  return null;
}

export async function sendFeedback(client: SupabaseClient | null, kind: FeedbackKind, body: string, email: string): Promise<FeedbackResult> {
  if (!client || feedbackProblem(body, email)) return 'error';
  const { error } = await client.from('user_feedback').insert({ kind, body: body.trim(), reply_email: email.trim() || null });
  if (!error) return 'ok';
  return /feedback_limit/.test(`${error.message} ${error.details ?? ''}`) ? 'limit' : 'error';
}

export interface MyFeedback { id: string; kind: FeedbackKind; body: string; createdAt: string; resolvedAt: string | null }

/** 내가 남긴 문의 최근 20개(서버가 내 계정 것만 돌려준다). 새 함수가 아직 없거나 실패하면 null이라 화면은 이 구역을 숨긴다. */
export async function listMyFeedback(client: SupabaseClient | null, signal?: AbortSignal): Promise<MyFeedback[] | null> {
  if (!client) return null;
  try {
    let query = client.rpc('my_feedback', { p_limit: 20 });
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (error || !Array.isArray(data)) return null;
    return (data as Array<Record<string, unknown>>).flatMap((row) => {
      const kind = FEEDBACK_KINDS.find(([id]) => id === row.kind)?.[0];
      if (typeof row.id !== 'string' || !kind || typeof row.body !== 'string' || typeof row.created_at !== 'string') return [];
      return [{ id: row.id, kind, body: row.body, createdAt: row.created_at, resolvedAt: typeof row.resolved_at === 'string' ? row.resolved_at : null }];
    });
  } catch { return null; }
}

/** "12월 6일"(한국 시각 기준). 날짜를 읽을 수 없으면 빈 글. */
export function monthDay(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const part = (type: 'month' | 'day') => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', [type]: 'numeric' }).format(date).replace(/\D/g, '');
  return `${part('month')}월 ${part('day')}일`;
}
