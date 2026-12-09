/** 서버(PostgREST)는 한 번에 최대 1000행만 돌려준다. 그보다 많을 수 있는 목록은 이 함수로 쪽을 나눠 끝까지 읽는다.
 * 한 번만 읽으면 1000개 밖의 행이 조용히 빠진다(판정이 빠져 "AI 확인 전"으로 남았던 원인, 2026-11-30).
 * 쪽마다 같은 정렬이어야 하므로 query는 끝이 겹치지 않는 정렬(마지막에 고유한 열)을 써야 한다. */
export const PAGE_ROWS = 1000;
const MAX_PAGES = 20;

type Page<T> = PromiseLike<{ data: T[] | null; error: unknown }>;

/** 첫 쪽이 꽉 차면 다음 쪽들을 한 번에 이만큼씩 동시에 요청한다. 결과 순서는 쪽 번호 순서 그대로다. */
const CONCURRENCY = 3;

export async function readAllRows<T>(page: (from: number, to: number) => Page<T>): Promise<{ data: T[]; error: unknown }> {
  const rows: T[] = [];
  const range = (n: number) => page(n * PAGE_ROWS, n * PAGE_ROWS + PAGE_ROWS - 1);
  const first = await range(0);
  if (first.error) return { data: rows, error: first.error };
  rows.push(...(first.data ?? []));
  if ((first.data?.length ?? 0) < PAGE_ROWS) return { data: rows, error: null };
  for (let n = 1; n < MAX_PAGES; n += CONCURRENCY) {
    const wave = await Promise.all(Array.from({ length: Math.min(CONCURRENCY, MAX_PAGES - n) }, (_, i) => range(n + i)));
    for (const { data, error } of wave) {
      if (error) return { data: rows, error };
      const got = data ?? [];
      rows.push(...got);
      if (got.length < PAGE_ROWS) return { data: rows, error: null };
    }
  }
  return { data: rows, error: null };
}
