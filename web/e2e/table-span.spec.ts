import { test, expect, type Page } from '@playwright/test';

// cse-notice/230227의 표. 병합 칸(rowspan·colspan)이 지워지면 줄이 계단처럼 어긋난다.
const TABLE = '<table><tbody><tr><td rowspan="2"><p>학과</p></td><td colspan="2"><p>삭제과목</p></td><td colspan="2"><p>신규과목</p></td></tr><tr><td><p>학수번호</p></td><td><p>교과목명</p></td><td><p>학수번호</p></td><td><p>교과목명</p></td></tr><tr><td><p>컴퓨터공학과</p></td><td><p>CSE3036</p></td><td><p>컴퓨터공학세미나</p></td><td><p>SWE3018</p></td><td><p>소프트웨어세미나</p></td></tr></tbody></table>';
const WIDE = `<table><thead><tr><td><p>구분</p></td>${'<td><p>교과목명</p></td>'.repeat(30)}</tr></thead><tbody><tr><th colspan="0">머리</th>${'<td><p>SWE3018 2026-12-24</p></td>'.repeat(30)}</tr></tbody></table>`;
const ODD = '<table><tbody><tr><td colspan="999999" rowspan="-3">큰 값 칸</td></tr><tr><td colspan="abc" rowspan="0">이상한 값 칸</td></tr></tbody></table>';

async function show(page: Page, html: string) {
  await page.goto('/?api=sample/api/v1');
  await page.waitForFunction(() => !!customElements.get('notice-detail-screen'));
  await page.evaluate((html) => {
    document.querySelector('notice-app')!.remove();
    const el = document.createElement('notice-detail-screen') as HTMLElement & { model: unknown };
    el.id = 'table-check';
    el.style.display = 'block';
    document.body.append(el);
    el.model = { notice: { id: 'a/1', source_id: 'a', article_no: '1', title: '교과목 변경 안내', category: null, url: 'https://example.com', posted_on: '2026-12-01', pinned: false, deadline: null, first_seen: null }, source: '성대 공지', today: '2026-12-24', body: { version: 1, id: 'a/1', summary: null, body: null, body_html: html, attachments: [], ocr_text: [], fetched_at: '2026-12-24' }, interests: [], ai: null, rule: null, notified: false, retry() {} };
  }, html);
  await expect(page.locator('#table-check .rich table').first()).toBeVisible();
}

const noPageOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('merged cells keep their span and rows line up, codes stay on one line', async ({ page }) => {
  await show(page, TABLE);
  const cells = await page.locator('#table-check .rich td').evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node.querySelector('p') ?? node);
    const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0 && r.height < 30).map((r) => Math.round(r.top))).size;
    return { text: node.textContent, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, lines };
  }));
  const [dept, removed, added, no1, name1, no2, name2, cse, c1, n1, c2, n2] = cells;
  const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1.5);
  near(dept.bottom, no1.bottom);
  near(removed.left, no1.left); near(removed.right, name1.right);
  near(added.left, no2.left); near(added.right, name2.right);
  near(added.right, n2.right); near(name2.right, n2.right);
  near(dept.left, cse.left); near(dept.right, cse.right);
  near(no1.left, c1.left); near(name1.left, n1.left); near(no2.left, c2.left);
  expect([c1.lines, c2.lines]).toEqual([1, 1]);
  expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
});

test('only a wide table scrolls, and the scroll area takes keyboard focus', async ({ page }) => {
  await show(page, TABLE + WIDE);
  const [small, wide] = await page.locator('#table-check .table-scroll').all();
  expect(await wide.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await expect(wide).toHaveAttribute('tabindex', '0');
  await expect(wide).toHaveAttribute('role', 'region');
  await expect(wide).toHaveAttribute('aria-label', /표/);
  if (await small.evaluate((node) => node.scrollWidth <= node.clientWidth)) await expect(small).not.toHaveAttribute('tabindex');
  await wide.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => wide.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
  // th와 thead 칸만 배경이 다르다.
  const background = (selector: string) => page.locator(`#table-check ${selector}`).first().evaluate((node) => getComputedStyle(node).backgroundColor);
  const plain = await background('tbody td');
  expect(await background('thead td')).not.toBe(plain);
  expect(await background('th')).toBe(await background('thead td'));
});

test('abnormal span values are kept in a safe range', async ({ page }) => {
  await show(page, ODD);
  const spans = await page.locator('#table-check .rich td').evaluateAll((nodes) => nodes.map((node) => [node.getAttribute('colspan'), node.getAttribute('rowspan')]));
  expect(spans).toEqual([['50', null], [null, null]]);
  expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
});

// 실제 공지에서 본 병합 모양(내용은 지어낸 것). 정리 단계에서 속성이 사라지거나 값이 바뀌면 실패한다.
const td = (text: string, attrs = '') => `<td${attrs}><p><span>${text}</span></p></td>`;
const tr = (...cells: string[]) => `<tr>${cells.join('')}</tr>`;
const table = (...rows: string[]) => `<table><tbody>${rows.join('')}</tbody></table>`;
const SHAPES: Record<string, string> = {
  '머리 줄 전체 병합': table(tr(td('모집 안내', ' colspan="6" rowspan="1"')), tr(...['가', '나', '다', '라', '마', '바'].map((t) => td(`항목${t}`, ' colspan="1" rowspan="1"')))),
  '긴 세로 병합': table(tr(td('전공', ' rowspan="10"'), td('과목 1')), ...Array.from({ length: 9 }, (_, i) => tr(td(`과목 ${i + 2}`)))),
  '가로·세로 동시 병합': table(tr(td('구분', ' colspan="2" rowspan="2"'), td('일정')), tr(td('장소')), tr(td('서류'), td('면접'), td('발표'))),
  '표 안의 표': table(tr(td('지원 자격', ' rowspan="2"'), `<td>${table(tr(td('학년', ' colspan="2"')), tr(td('3학년'), td('4학년')))}</td>`), tr(td('제한 없음'))),
  '빈 줄이 낀 표': table(tr(td('기간', ' rowspan="2"'), td('1차')), tr(), tr(td('2차'), td('비고'))),
  '머리 칸 병합': '<table><thead><tr><th rowspan="2"><p>구분</p></th><th colspan="2"><p>인원</p></th></tr><tr><th><p>학부</p></th><th><p>대학원</p></th></tr></thead><tbody><tr><td><p>합계</p></td><td><p>3명</p></td><td><p>2명</p></td></tr></tbody></table>',
};

for (const [name, html] of Object.entries(SHAPES)) {
  test(`${name}: every span attribute survives sanitizing`, async ({ page }) => {
    await show(page, html);
    const [before, after] = await page.locator('#table-check .rich').evaluate((rich, html) => {
      const spans = (root: ParentNode) => [...root.querySelectorAll('td,th')].map((cell) => `${cell.getAttribute('colspan')}/${cell.getAttribute('rowspan')}`);
      return [spans(new DOMParser().parseFromString(html, 'text/html')), spans(rich)];
    }, html);
    expect(after).toEqual(before);
    expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
  });
}
