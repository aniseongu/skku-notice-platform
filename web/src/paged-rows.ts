/** 서버(PostgREST)는 한 번에 최대 1000행만 돌려준다. 그보다 많을 수 있는 목록은 이 함수로 쪽을 나눠 끝까지 읽는다.
 * 한 번만 읽으면 1000개 밖의 행이 조용히 빠진다(판정이 빠져 "AI 확인 전"으로 남았던 원인, 2026-11-30).
 * 쪽마다 같은 정렬이어야 하므로 query는 끝이 겹치지 않는 정렬(마지막에 고유한 열)을 써야 한다. */
export const PAGE_ROWS = 1000;
const MAX_PAGES = 20;

type Page<T> = PromiseLike<{ data: T[] | null; error: unknown }>;

/** 여러 쪽이 필요하면 한 번에 이만큼씩 동시에 요청한다. 결과 순서는 쪽 번호 순서 그대로다. */
const CONCURRENCY = 3;

export async function readAllRows<T>(page: (from: number, to: number) => Page<T>, expectedRows?: number): Promise<{ data: T[]; error: unknown }> {
  const rows: T[] = [];
  const range = (n: number) => page(n * PAGE_ROWS, n * PAGE_ROWS + PAGE_ROWS - 1);
  // 서명의 건수는 동시 요청 수만 정한다. 도중에 행이 늘어도 짧은 쪽이 올 때까지 계속 읽는다.
  const hintedPages = expectedRows && Number.isSafeInteger(expectedRows) && expectedRows > 0 ? Math.ceil(expectedRows / PAGE_ROWS) : 0;
  for (let n = 0; n < MAX_PAGES;) {
    const remaining = hintedPages ? Math.max(1, hintedPages - n) : (n === 0 ? 1 : CONCURRENCY);
    const size = Math.min(CONCURRENCY, MAX_PAGES - n, remaining);
    const wave = await Promise.all(Array.from({ length: size }, (_, i) => range(n + i)));
    n += size;
    for (const { data, error } of wave) {
      if (error) return { data: rows, error };
      const got = data ?? [];
      rows.push(...got);
      if (got.length < PAGE_ROWS) return { data: rows, error: null };
    }
  }
  return { data: rows, error: null };
}
