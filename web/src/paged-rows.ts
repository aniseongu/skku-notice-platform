/** 서버(PostgREST)는 한 번에 최대 1000행만 돌려준다. 그보다 많을 수 있는 목록은 이 함수로 쪽을 나눠 끝까지 읽는다.
 * 한 번만 읽으면 1000개 밖의 행이 조용히 빠진다(판정이 빠져 "AI 확인 전"으로 남았던 원인, 2026-11-30).
 * 쪽마다 같은 정렬이어야 하므로 query는 끝이 겹치지 않는 정렬(마지막에 고유한 열)을 써야 한다. */
export const PAGE_ROWS = 1000;
const MAX_PAGES = 20;

type Page<T> = PromiseLike<{ data: T[] | null; error: unknown }>;

export async function readAllRows<T>(page: (from: number, to: number) => Page<T>): Promise<{ data: T[]; error: unknown }> {
  const rows: T[] = [];
  for (let n = 0; n < MAX_PAGES; n++) {
    const { data, error } = await page(n * PAGE_ROWS, n * PAGE_ROWS + PAGE_ROWS - 1);
    if (error) return { data: rows, error };
    const got = data ?? [];
    rows.push(...got);
    if (got.length < PAGE_ROWS) break;
  }
  return { data: rows, error: null };
}
