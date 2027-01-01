// 본문 표(rich.ts). DOM 없이 시험할 수 있게 정리 규칙과 표 틀을 따로 둔다.

// DOMPurify는 URI_SAFE가 아닌 속성의 값도 ALLOWED_URI_REGEXP에 맞아야 남긴다.
// 주소를 http(s)·mailto로 좁혔기 때문에, 숫자 값인 병합 속성은 여기 적어야 지워지지 않는다.
export const URI_RULES = {
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
  ADD_URI_SAFE_ATTR: ['colspan', 'rowspan'],
};

const SPAN_LIMIT: Record<string, number> = { colspan: 50, rowspan: 200 };

/** 병합 칸 수를 안전한 범위로 맞춘다. 1보다 작거나 정수가 아니면 null(속성을 버린다). 병합 속성이 아니면 그대로 둔다. */
export function safeSpan(name: string, value: string): string | null {
  const limit = SPAN_LIMIT[name];
  if (!limit) return value;
  const count = /^\s*\d+\s*$/.test(value) ? Number(value) : 0;
  return count >= 1 ? String(Math.min(count, limit)) : null;
}

/** 넓은 표는 화면 전체가 아니라 표 구역만 가로로 밀 수 있게 감싼다. 받는 HTML은 이미 정리된 것이다. */
export function frameTables(html: string): string {
  if (!/<table/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const table of doc.querySelectorAll('table')) {
    const frame = doc.createElement('div');
    frame.className = 'table-scroll';
    table.replaceWith(frame);
    frame.append(table);
  }
  return doc.body.innerHTML;
}

/** 실제로 넘치는 표 구역만 탭으로 닿게 하고 이름을 붙인다. 정리 함수를 돌려준다. */
export function watchTableScroll(root: HTMLElement): () => void {
  const update = () => root.querySelectorAll<HTMLElement>('.table-scroll').forEach((frame) => {
    const scrolls = frame.scrollWidth > frame.clientWidth;
    if (scrolls === frame.hasAttribute('tabindex')) return;
    if (scrolls) {
      frame.setAttribute('tabindex', '0');
      frame.setAttribute('role', 'region');
      frame.setAttribute('aria-label', '표, 옆으로 밀어서 볼 수 있습니다');
    } else ['tabindex', 'role', 'aria-label'].forEach((name) => frame.removeAttribute(name));
  });
  const resize = new ResizeObserver(update);
  const observe = () => { resize.disconnect(); [root, ...root.querySelectorAll('table')].forEach((node) => resize.observe(node)); update(); };
  // 그림 주소가 바뀌면 본문 HTML이 통째로 바뀐다.
  const changes = new MutationObserver(observe);
  changes.observe(root, { childList: true });
  observe();
  return () => { resize.disconnect(); changes.disconnect(); };
}
