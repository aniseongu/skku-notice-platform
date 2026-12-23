/** 동아리·학회 분류. 목록의 분류 고르기, 동아리 찾기, 올리기 창이 같은 목록과 이름을 쓴다. category는 공지에 적혀 오는 분류 값이다(연합만 화면 이름과 다르다). */
export const CLUB_KINDS = [
  { id: 'central', label: '중앙동아리', category: '중앙동아리' },
  { id: 'college', label: '단과대 동아리', category: '단과대 동아리' },
  { id: 'academic', label: '학회', category: '학회' },
  { id: 'federation', label: '외부 연합', category: '연합 동아리' },
] as const;

/** 모집 글의 소속 표시: 교내 글은 "교내"와 분류, 외부 연합 글은 "외부 연합"만. 저장 탭은 다른 게시판과 섞여 "동아리"를 덧붙인다.
 *  동아리·학회 글이 아니면 null. */
export function clubPlace(notice: { source_id: string; category?: string | null }, saved = false): { source: string; category: string | null } | null {
  if (notice.source_id !== 'club-campus' && notice.source_id !== 'club-federation') return null;
  const federation = notice.source_id === 'club-federation';
  const place = federation ? '외부 연합' : '교내';
  const category = federation ? null : CLUB_KINDS.find((kind) => kind.id !== 'federation' && kind.category === notice.category)?.category ?? null;
  return { source: saved ? `${place} 동아리` : place, category };
}
