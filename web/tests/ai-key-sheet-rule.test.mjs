import test from 'node:test';
import assert from 'node:assert/strict';
import { aiKeySheetDue, aiKeySheetWanted } from '../src/ai-key-sheet-rule.ts';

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
