import type { SupabaseClient } from '@supabase/supabase-js';
import type { Judgement } from './data.ts';

/** 내 키로 매긴 판정을 원본의 판정 모양(Judgement)으로 바꾼다. 목록 줄과 상세가 같은 코드로 그린다. */
export interface MyJudgment { verdict: 'relevant' | 'maybe' | 'not_relevant'; reason: string; model: string; deadline: string | null; deadlineKind: '마감' | '일정' | null }

const VERDICTS = new Set(['relevant', 'maybe', 'not_relevant']);

export function asJudgement(mine: MyJudgment): Judgement {
  return { rule_name: null, priority: null, reasons: [], interests: [], ai: { verdict: mine.verdict, reason: mine.reason, model: mine.model }, notified: false };
}

const PAGE = 1000;      // 서버가 한 번에 돌려주는 최대 행 수(PostgREST max rows)
const MAX_PAGES = 20;

/** 내가 매긴 모든 판정(본인 행만 읽힌다). 1000개씩 나눠 끝까지 읽는다.
 * 한 번만 읽으면 판정이 1000개를 넘는 계정에서 오래된 판정이 빠져, 판정된 공지가 "AI 확인 전"으로 남았다(2026-11-30). */
export async function loadMyJudgments(client: SupabaseClient, userId: string): Promise<Map<string, MyJudgment>> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await client.from('user_notice_judgments')
      .select('notice_id,verdict,reason,model,deadline,deadline_kind').eq('user_id', userId)
      .order('created_at', { ascending: false }).order('notice_id', { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw error;
    const got = (data ?? []) as Record<string, unknown>[];
    rows.push(...got);
    if (got.length < PAGE) break;
  }
  const map = new Map<string, MyJudgment>();
  for (const row of rows) {
    if (typeof row.notice_id !== 'string' || typeof row.verdict !== 'string' || !VERDICTS.has(row.verdict) || typeof row.reason !== 'string' || !row.reason.trim()) continue;
    map.set(row.notice_id, {
      verdict: row.verdict as MyJudgment['verdict'], reason: row.reason, model: typeof row.model === 'string' ? row.model : '',
      deadline: typeof row.deadline === 'string' ? row.deadline : null,
      deadlineKind: row.deadline_kind === '마감' || row.deadline_kind === '일정' ? row.deadline_kind : null,
    });
  }
  return map;
}

/** 내 관심 키워드가 제목·본문·그림 속 글자에 있는 공지(서버가 찾아 준다). 공지 번호 → 맞은 키워드 */
export async function loadMyInterests(client: SupabaseClient): Promise<Map<string, string[]>> {
  const { data, error } = await client.rpc('my_notice_interests', { p_limit: 300 });
  if (error) throw error;
  const map = new Map<string, string[]>();
  for (const row of (data ?? []) as { notice_id?: unknown; words?: unknown }[]) {
    if (typeof row.notice_id === 'string' && Array.isArray(row.words)) map.set(row.notice_id, row.words.filter((w): w is string => typeof w === 'string'));
  }
  return map;
}
