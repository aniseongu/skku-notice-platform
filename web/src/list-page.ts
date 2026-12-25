// 성대 공지·인턴 공고·현장실습 목록은 30건씩 그린다. 저장·동아리는 전부 그린다. 거르기·검색·탭 숫자는 늘 전체 목록에서 한다.
export const PAGE_ROWS = 30;
export interface ListPage { tab: string; limit: number; last: string | null; reveal: string | null }

export const firstPage = (tab: string): ListPage => ({ tab, limit: PAGE_ROWS, last: null, reveal: null });
export const pagedTab = (tab: string): boolean => tab !== 'saved' && tab !== 'club';

/** `ids`는 화면에 그리는 순서의 전체 목록. 몇 번째까지 그릴지 돌려주고 `page`에 적어 둔다.
 *  `reveal`(키보드로 옮긴 공지)은 다음 묶음까지 펼치고, `anchor`이면 위에 새 글이 끼어도 보던 마지막 줄을 남긴다. */
export function pageEnd(ids: readonly string[], page: ListPage, anchor: boolean): number {
  if (page.reveal !== null) {
    const index = ids.indexOf(page.reveal);
    if (index >= page.limit) page.limit = Math.ceil((index + 1) / PAGE_ROWS) * PAGE_ROWS;
    page.reveal = null;
  }
  if (anchor && page.last !== null) page.limit = Math.max(page.limit, ids.indexOf(page.last) + 1);
  const end = Math.min(page.limit, ids.length);
  page.last = end ? ids[end - 1] : null;
  return end;
}

const KEY = 'list-page';
/** 새로고침·업데이트로 다시 열어도 펼친 수를 잇는다(스크롤 복원이 닿을 높이가 있어야 한다). 이 탭에만 둔다. */
export function loadPage(): ListPage {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    if (saved && typeof saved.tab === 'string' && Number.isInteger(saved.limit) && saved.limit > PAGE_ROWS) return { ...firstPage(saved.tab), limit: saved.limit };
  } catch { /* 저장소를 못 쓰면 처음 묶음부터 */ }
  return firstPage('');
}
export function storePage(page: ListPage): void {
  try {
    if (page.limit > PAGE_ROWS) sessionStorage.setItem(KEY, JSON.stringify({ tab: page.tab, limit: page.limit }));
    else sessionStorage.removeItem(KEY);
  } catch { /* 저장소를 못 쓰면 기억하지 않는다 */ }
}
