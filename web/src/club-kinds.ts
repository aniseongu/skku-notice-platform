/** 동아리·학회 분류. 목록의 분류 고르기, 동아리 찾기, 올리기 창이 같은 목록과 이름을 쓴다. category는 공지에 적혀 오는 분류 값이다. */
export const CLUB_KINDS = [
  { id: 'central', label: '중앙', category: '중앙동아리' },
  { id: 'college', label: '단과대', category: '단과대 동아리' },
  { id: 'academic', label: '학회', category: '학회' },
  { id: 'federation', label: '연합', category: '연합 동아리' },
] as const;
