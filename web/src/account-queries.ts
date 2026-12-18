import { QueryClient, QueryObserver } from '@tanstack/query-core';
import { clearMineCache } from './delta-sync.ts';
import { isRestrictedError, restriction } from './service-restriction.ts';

// (gcTime을 끝없이 둔 것은 결과가 계정별 키로만 쌓이고 로그아웃·계정 바뀜 때 removeQueries로 비우기 때문이다.)
// 계정별 데이터 조회의 공용 틀(TanStack Query의 QueryClient, 화면 없이 쓴다): 같은 키의 동시 요청 합치기, staleTime 안의 반복 요청 생략,
// 실패 시 지수 백오프 재시도, 계정 바뀜·로그아웃 때 키 단위 비우기. 키에 userId가 들어 있어 다른 계정의 결과와 섞이지 않는다.
export const accountQueries = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: 2, retryDelay: (n) => Math.min(500 * 2 ** n, 8000), refetchOnWindowFocus: false } } });

export const MINE_STALE_MS = 30_000;
export const mineKey = (kind: string, userId: string) => ['mine', userId, kind] as const;

/** kind('judgments' 등) 한 종류를 읽는다. staleTime 안이면 직전 결과를, 아니면 fn을 부른다. force면 항상 부른다. */
export function fetchMine<T>(kind: string, userId: string, fn: () => Promise<T>, force = false): Promise<T> {
  // retry 0: 첫 화면(accountDataLoaded·목록 캐시 저장)이 이 조회들의 끝을 기다리므로 실패 재시도로 1.5초 늘리지 않는다. 다시 읽기는 다음 새로고침이 한다.
  return accountQueries.fetchQuery({ queryKey: mineKey(kind, userId), queryFn: fn, staleTime: force ? 0 : MINE_STALE_MS, retry: 0 });
}

/** 로그아웃·계정 삭제·계정 바뀜: 이 계정의 조회 결과와 기기 캐시를 모두 지운다. */
export async function clearAccountQueries(userId: string): Promise<void> {
  accountQueries.removeQueries({ queryKey: ['mine', userId] });
  accountQueries.removeQueries({ queryKey: ['backfill', userId] });
  await clearMineCache(userId);
}

export const BACKFILL_FIRST_MS = 60_000;
export const BACKFILL_MAX_MS = 10 * 60_000;
export const BACKFILL_IDLE_MS = 20 * 60_000;
/** n번째(1부터) 확인 뒤 다음 확인까지: 1분, 2분, 4분 … 최대 10분. */
export const backfillDelay = (updates: number): number => Math.min(BACKFILL_FIRST_MS * 2 ** Math.max(updates - 1, 0), BACKFILL_MAX_MS);

/** 판정 채우기 남은 수를 가끔 확인한다. count만 읽고(공지·판정 목록은 읽지 않는다), 간격이 늘어나며, 0이 되거나
 * 수가 20분 넘게 그대로면 스스로 멈춘다(한도 소진 등으로 워커가 못 줄이는 경우). 멈춘 뒤에도 refetch()로 한 번 더 읽을 수 있고
 * (공지 목록 새로고침 때 부른다), 수가 달라졌으면 다시 간격 확인이 이어진다. 수가 줄었을 때만 onDecrease(판정 변경분 받기)를 부른다. 탭이 백그라운드면 쉰다. */
export function startBackfillPoll(opts: { userId: string; load: () => Promise<number>; onCount: (count: number) => void; onDecrease: () => void; now?: () => number }): { stop: () => void; refetch: () => void } {
  const now = opts.now ?? Date.now;
  let last: number | null = null, changedAt = now(), stopped = false, restrictedFailure = false;
  const observer = new QueryObserver<number>(accountQueries, {
    queryKey: ['backfill', opts.userId], staleTime: 0, gcTime: 0, retry: (failures, error) => failures < 1 && !isRestrictedError(error),
    queryFn: async () => {
      let count: number;
      // 읽기에 실패하면(요청 제한 포함) 마지막으로 읽은 값을 그대로 두고, 풀린 뒤 다시 읽는다. 실패 동안은 "수가 그대로" 시간으로 세지 않는다.
      try { count = await opts.load(); restrictedFailure = false; } catch (error) { changedAt = now(); restrictedFailure = isRestrictedError(error); throw error; }
      if (last === null || count !== last) changedAt = now();
      const decreased = last !== null && count < last;
      last = count;
      if (!stopped) { opts.onCount(count); if (decreased) opts.onDecrease(); }
      return count;
    },
    refetchInterval: (query) => {
      const count = query.state.data;
      // 마지막 읽기가 요청 제한(402)으로 실패했으면 제한이 풀린 뒤 다시 읽는다. 그 밖의 실패는 전과 같다(0으로 보고 멈춘다).
      if (!stopped && query.state.status === 'error' && restrictedFailure) return Math.max(backfillDelay(Math.max(query.state.dataUpdateCount, 1)), restriction.remainingMs());
      if (stopped || typeof count !== 'number' || count <= 0 || now() - changedAt >= BACKFILL_IDLE_MS) return false;
      return Math.max(backfillDelay(query.state.dataUpdateCount), restriction.remainingMs());   // 요청 제한(402) 중에는 풀릴 때까지 기다린다
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  return { stop: () => { stopped = true; unsubscribe(); }, refetch: () => { if (!stopped && (restrictedFailure || (last !== null && last > 0))) void observer.refetch().catch(() => undefined); } };
}
