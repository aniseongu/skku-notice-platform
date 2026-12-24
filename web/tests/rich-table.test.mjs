import assert from 'node:assert/strict';
import test from 'node:test';
import { safeSpan, URI_RULES } from '../src/rich-table.ts';

// cse-notice/230227의 표 머리. DOMPurify는 URI_SAFE가 아닌 속성의 값을 ALLOWED_URI_REGEXP로 거른다.
const TABLE = '<tr><td rowspan="2"><p>학과</p></td><td colspan="2"><p>삭제과목</p></td><td colspan="2"><p>신규과목</p></td></tr>';

test('the merge attributes of the sample table survive the address rule', () => {
  const attributes = [...TABLE.matchAll(/(colspan|rowspan)="([^"]*)"/g)];
  assert.equal(attributes.length, 3);
  for (const [, name, value] of attributes) {
    assert.ok(URI_RULES.ADD_URI_SAFE_ATTR.includes(name) || URI_RULES.ALLOWED_URI_REGEXP.test(value), `${name}="${value}"`);
    assert.equal(safeSpan(name, value), value);
  }
  // 주소 속성은 계속 주소 규칙을 따른다.
  assert.ok(!URI_RULES.ADD_URI_SAFE_ATTR.some((name) => name === 'href' || name === 'src'));
});

test('abnormal spans are clamped or dropped', () => {
  assert.equal(safeSpan('colspan', '999999999'), '50');
  assert.equal(safeSpan('rowspan', '65534'), '200');
  for (const value of ['0', '-3', '1.5', 'abc', '']) assert.equal(safeSpan('colspan', value), null, value);
  assert.equal(safeSpan('alt', '표 그림'), '표 그림');
});
