// Keep the date markers aligned with src/skku_notice/deadline.py.
const datePattern = /(?<!\d)(?:(20\d{2})\s*(?:[./-]|년)\s*)?(\d{1,2})\s*(?:[./-]|월)\s*(\d{1,2})(?!\d)\s*(?:일|\.)?(?:\s*\([월화수목금토일]\))?/g;
const openEnd = /^\s*(?:부터\s*)?(?:[~∼～〜–-]\s*)?(?:채용|충원|선발|모집\s*인원\s*충원)\s*시\s*까지/;
const endAfter = /^\s*(?:(?:(?:오전|오후)?\s*\d{1,2}\s*시(?:\s*\d{1,2}\s*분)?|\d{1,2}:\d{2}))?\s*(?:까지|마감)/;
const endBefore = /(?:마감(?:일|기한)?\s*[:：]?\s*|[~∼～]\s*)$/;

export function isOpenPeriodStart(at: string, ...texts: string[]): boolean {
  const kst = new Date(Date.parse(at) + 9 * 3600 * 1000);
  let matchedStart = false;
  for (const text of texts) {
    for (const match of text.matchAll(datePattern)) {
      const [, year, month, day] = match;
      if ((year && Number(year) !== kst.getUTCFullYear())
        || Number(month) !== kst.getUTCMonth() + 1 || Number(day) !== kst.getUTCDate()) continue;
      const after = text.slice(match.index + match[0].length).split('\n', 1)[0];
      if (openEnd.test(after)) matchedStart = true;
      else if (endAfter.test(after) || endBefore.test(text.slice(Math.max(0, match.index - 15), match.index))) return false;
    }
  }
  return matchedStart;
}
