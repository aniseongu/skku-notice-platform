import type { Notice } from './data';

/** DB 정렬(게시일, 처음 본 시각, 번호 내림차순)과 같은 순서. Postgres의 내림차순은 빈 값(null)이 앞에 온다. */
function newestFirst(a: Notice, b: Notice): number {
  const field = (x: string | null | undefined, y: string | null | undefined) => {
    if (x === y) return 0;
    if (x == null) return -1;
    if (y == null) return 1;
    return x < y ? 1 : -1;
  };
  return field(a.posted_on, b.posted_on) || field(a.first_seen, b.first_seen) || field(a.id, b.id);
}

/** 먼저 받은 최신 공지를 지금 목록에 id 기준으로 합친다(같은 id는 새 행). 숨길 공지(만료·중지·AI 대기)는 keep이 걸러낸다.
 * 전체 조회가 끝나면 그 결과가 정답으로 이 목록을 교체하므로 삭제·만료는 그때 반영된다. */
export function mergeLatestNotices(current: readonly Notice[], latest: readonly Notice[], keep: (notice: Notice) => boolean): Notice[] {
  const incoming = new Map(latest.filter(keep).map((notice) => [notice.id, notice]));
  const merged = current.filter((notice) => !incoming.has(notice.id));
  merged.push(...incoming.values());
  return merged.sort(newestFirst);
}
