import type { SupabaseClient } from '@supabase/supabase-js';
import type { Judgement } from './data.ts';
import { readAllRows } from './paged-rows.ts';
import { deltaSource } from './delta-sync.ts';
import { fetchMine } from './account-queries.ts';
import { loadTombstones, mergeTombstones } from './ai-tombstones.ts';

/** 내 키로 매긴 판정을 원본의 판정 모양(Judgement)으로 바꾼다. 목록 줄과 상세가 같은 코드로 그린다. */
export interface MyJudgment { verdict: 'relevant' | 'maybe' | 'not_relevant'; reason: string; model: string; deadline: string | null; deadlineKind: '마감' | '일정' | null }

const VERDICTS = new Set(['relevant', 'maybe', 'not_relevant']);

export function asJudgement(mine: MyJudgment): Judgement {
  return { rule_name: null, priority: null, reasons: [], interests: [], ai: { verdict: mine.verdict, reason: mine.reason, model: mine.model }, notified: false };
}

/** 서버 행 하나를 판정으로 바꾼다. 쓸 수 없는 행(빈 이유 등)은 null이라 목록에서 빠진다. */
export function parseJudgment(row: Record<string, unknown>): MyJudgment | null {
  if (typeof row.verdict !== 'string' || !VERDICTS.has(row.verdict) || typeof row.reason !== 'string' || !row.reason.trim()) return null;
  return {
    verdict: row.verdict as MyJudgment['verdict'], reason: row.reason, model: typeof row.model === 'string' ? row.model : '',
    deadline: typeof row.deadline === 'string' ? row.deadline : null,
    deadlineKind: row.deadline_kind === '마감' || row.deadline_kind === '일정' ? row.deadline_kind : null,
  };
}

const judgmentSource = deltaSource<MyJudgment>('judgments');

/** 내가 매긴 모든 판정(본인 행만 읽힌다). 처음엔 1000개씩 나눠 끝까지 읽고(1000개 넘는 계정에서 오래된 판정이 빠져 "AI 확인 전"으로 남았던 2026-11-30 문제),
 * 그 뒤에는 기기에 둔 행에 updated_at이 바뀐 행만 합친다(증분 동기화, delta-sync.ts). 서버에서 지워진 행은 삭제 표지(user_notice_ai_tombstones)로 알아내고, 표지가 3일 뒤 정리되므로 24시간마다의 전체 다시 받기가 안전망이다. force면 30초 재사용을 건너뛴다. */
export async function loadMyJudgments(client: SupabaseClient, userId: string, force = false): Promise<Map<string, MyJudgment>> {
  return fetchMine('judgments', userId, () => judgmentSource.load(userId, async (since) => {
    // 전체 받기는 바뀌지 않는 키(notice_id) 순서로 쪽을 나눈다(쪽 사이에 행이 바뀌어도 밀리거나 빠지지 않는다). 변경분은 updated_at 순서다.
    const { data: rows, error } = await readAllRows<Record<string, unknown>>((from, to) => {
      let query = client.from('user_notice_judgments').select('notice_id,verdict,reason,model,deadline,deadline_kind,updated_at').eq('user_id', userId);
      if (since) query = query.gt('updated_at', since).order('updated_at', { ascending: true });
      return query.order('notice_id', { ascending: true }).range(from, to);
    });
    if (error) throw error;
    const changed = rows.filter((row) => typeof row.notice_id === 'string').map((row) => ({
      id: row.notice_id as string, updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null, value: parseJudgment(row),
    }));
    return since ? mergeTombstones(changed, await loadTombstones(client, userId, 'judgment', since)) : changed;
  }), force);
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

/** 내 AI 작업(관련 판정, 졸업요건, 번역)이 아직 끝나지 않아 목록에서 빼 둘 공지 번호. 서버가 알림과 같은 규칙으로 계산한다(my_ai_waiting_notices).
 * 함수가 없거나 실패하면 null이라, 호출한 쪽이 예전 방식(판정 유무로 추정)으로 돌아간다. */
export async function loadMyAiWaiting(client: SupabaseClient): Promise<Set<string> | null> {
  const { data, error } = await client.rpc('my_ai_waiting_notices');
  if (error || !Array.isArray(data)) return null;
  return new Set(data.filter((id): id is string => typeof id === 'string'));
}
