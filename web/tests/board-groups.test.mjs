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

test('반도체특성화대학 is a program group, recommended to the same majors as the semiconductor boards', () => {
  assert.equal(boardCollege('ssu-notice'), null);   // 단과대가 아니라 학교 사업단이다
  for (const [college, department] of [['정보통신대학', '반도체시스템공학과'], ['정보통신대학', '전자전기공학부'], ['공과대학', '신소재공학부']]) {
    const ids = boardsForPrograms([{ college, department }]);
    assert.ok(ids.includes('ssu-notice') && ids.includes('ase-notice'), department);
  }
  assert.ok(!boardsForPrograms([{ college: '경영대학', department: '경영학과' }]).includes('ssu-notice'));
});
