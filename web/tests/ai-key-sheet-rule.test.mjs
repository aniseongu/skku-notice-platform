import test from 'node:test';
import assert from 'node:assert/strict';
import { aiKeySheetArmable, aiKeySheetDue, aiKeySheetWanted } from '../src/ai-key-sheet-rule.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000_000_000_000;
const ok = { keyMissing: true, summaryEmpty: true, due: true, otherSheetOpen: false, closed: false };

test('기록이 없으면 보이고 깨졌으면 보이지 않는다', () => {
  assert.equal(aiKeySheetDue(null, NOW), true);
  assert.equal(aiKeySheetDue('abc', NOW), false);
});
test('닫은 뒤 2일이 지나야 다시 보인다', () => {
  assert.equal(aiKeySheetDue(String(NOW - 2 * DAY + 1), NOW), false);
  assert.equal(aiKeySheetDue(String(NOW - 2 * DAY), NOW), true);
});
test('모든 조건이 맞을 때만 띄운다', () => {
  assert.equal(aiKeySheetWanted(ok), true);
  for (const key of ['keyMissing', 'summaryEmpty', 'due']) assert.equal(aiKeySheetWanted({ ...ok, [key]: false }), false);
  assert.equal(aiKeySheetWanted({ ...ok, otherSheetOpen: true }), false);
  assert.equal(aiKeySheetWanted({ ...ok, closed: true }), false);
});

test('앱을 연 경로: 공지를 열지 않아도 지연이 지나면(openReady) 띄우고, 다른 조건은 그대로 막는다', () => {
  const open = { ...ok, summaryEmpty: false, openReady: true };
  assert.equal(aiKeySheetWanted(open), true);
  assert.equal(aiKeySheetWanted({ ...open, openReady: false }), false);   // 지연 전
  for (const key of ['keyMissing', 'due']) assert.equal(aiKeySheetWanted({ ...open, [key]: false }), false);
  assert.equal(aiKeySheetWanted({ ...open, otherSheetOpen: true }), false);   // 알림·설치 시트·첫 설정·토스트가 먼저
  assert.equal(aiKeySheetWanted({ ...open, closed: true }), false);
});
test('타이머를 시작할 조건은 키 없음·2일 규칙·다른 시트 없음·안 닫음', () => {
  const base = { keyMissing: true, due: true, otherSheetOpen: false, closed: false };
  assert.equal(aiKeySheetArmable(base), true);
  for (const key of ['keyMissing', 'due']) assert.equal(aiKeySheetArmable({ ...base, [key]: false }), false);
  assert.equal(aiKeySheetArmable({ ...base, otherSheetOpen: true }), false);
  assert.equal(aiKeySheetArmable({ ...base, closed: true }), false);
});
