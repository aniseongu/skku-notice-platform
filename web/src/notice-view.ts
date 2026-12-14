import type { MyNoticeInfo } from './byok.ts';
import type { Notice, NoticeBody } from './data.ts';

// A bracketed status or completed statement is explicit even if the title also includes dates.
const statusMarker = /[\[(【]\s*(?:(?:모집|접수|지원)\s*)?마감(?:\s*(?:완료|됨))?\s*[\])】]/;
const completedRecruitment = /(?:^|\s)(?:모집|접수|지원)(?:이|가)?\s*마감\s*(?:완료|됨|됐습니다|되었습니다)[.!。]?\s*$/;
const terseClosure = /(?:^|\s)(?:모집|접수|지원)\s*마감[.!。]?\s*$/;
const dateBeforeClosure = /\d{1,2}\s*(?:월|[./-])\s*\d{1,2}\s*(?:일|\.)?\s*(?:\([월화수목금토일]\))?\s*(?:(?:\d{1,2}:\d{2}|(?:오전|오후)?\s*\d{1,2}\s*시(?:\s*\d{1,2}\s*분)?)\s*)?(?:까지\s*)?$/;

export function recruitmentClosed(title: string): boolean {
  if (statusMarker.test(title) || completedRecruitment.test(title)) return true;
  const suffix = terseClosure.exec(title);
  return !!suffix && !dateBeforeClosure.test(title.slice(0, suffix.index).trimEnd());
}

/** 제목에 날짜가 없으면 내 Gemini가 본문에서 읽은 마감을 보인다. 공유 데이터는 그대로 두고 내 화면에만 반영한다. */
export function withMyDeadline<T extends Pick<Notice, 'deadline' | 'title'> & { deadline_kind?: Notice['deadline_kind'] }>(notice: T, mine: Pick<MyNoticeInfo, 'deadline' | 'deadlineKind'> | null): T {
  if (recruitmentClosed(notice.title)) return notice.deadline || notice.deadline_kind
    ? { ...notice, deadline: null, deadline_kind: null }
    : notice;
  if (notice.deadline || !mine?.deadline) return notice;
  return { ...notice, deadline: mine.deadline, deadline_kind: mine.deadlineKind ?? notice.deadline_kind };
}

/** 본문과 그림 속 글자에서 찾은 관심 키워드(글자가 그대로 있을 때만). 원본은 서버가 찾아 알려 줬다. */
export function bodyInterests(
  keywords: readonly string[], body: NoticeBody | null | 'loading', matches: (keyword: string, text: string) => boolean,
): string[] {
  if (!body || body === 'loading') return [];
  const text = `${body.body ?? ''} ${(body.ocr_text ?? []).join(' ')}`;
  return keywords.filter((word) => matches(word, text));
}
