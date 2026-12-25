import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARD_CATALOG, COLLEGE_BOARD, OTHER_BOARDS, boardCollege, boardsForPrograms } from '../src/skku-boards.ts';

test('every catalog board has a group: its college or a named 기타 group', () => {
  const other = new Set(OTHER_BOARDS.map((board) => board.id));
  assert.deepEqual(BOARD_CATALOG.filter((board) => !boardCollege(board.id) && !other.has(board.id)).map((board) => board.id), []);
});

test('a board named after a college sits in that college', () => {
  for (const board of BOARD_CATALOG) for (const college of Object.keys(COLLEGE_BOARD)) {
    if (board.name.startsWith(`${college} `)) assert.equal(boardCollege(board.id), college, board.name);
  }
});

test('the second 사회과학대학 board is grouped but not recommended, and names stay distinct', () => {
  assert.equal(boardCollege('sscience-total-notice'), '사회과학대학');
  assert.ok(!boardsForPrograms([{ college: '사회과학대학', department: '행정학과' }]).includes('sscience-total-notice'));
  assert.equal(new Set(BOARD_CATALOG.map((board) => board.name)).size, BOARD_CATALOG.length);
});
