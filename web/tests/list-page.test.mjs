import test from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_ROWS, firstPage, pageEnd, pagedTab } from '../src/list-page.ts';

const ids = (n, prefix = 'n') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

test('공지·인턴·현장실습만 30건씩 그린다', () => {
  assert.equal(PAGE_ROWS, 30);
  assert.deepEqual(['all', 'intern', 'coop', 'saved', 'club'].map(pagedTab), [true, true, true, false, false]);
  assert.equal(pageEnd(ids(100), firstPage('all'), false), 30);
  assert.equal(pageEnd(ids(12), firstPage('all'), false), 12);
  assert.equal(pageEnd([], firstPage('all'), true), 0);
});

test('키보드로 묶음 밖 공지에 가면 그 묶음까지 펼친다', () => {
  const page = firstPage('all');
  page.reveal = 'n30';
  assert.equal(pageEnd(ids(100), page, false), 60);
  assert.equal(page.reveal, null);
  assert.equal(pageEnd(ids(100), page, false), 60);
});

test('펼치거나 내려 본 뒤 위에 새 글이 와도 보던 마지막 줄이 남는다', () => {
  const page = firstPage('all');
  pageEnd(ids(100), page, false);
  assert.equal(pageEnd([...ids(3, 'new'), ...ids(100)], page, true), 33);
  // 맨 위에 있으면 처음 묶음 그대로다.
  const top = firstPage('all');
  pageEnd(ids(100), top, false);
  assert.equal(pageEnd([...ids(3, 'new'), ...ids(100)], top, false), 30);
});

test('마지막 줄이 사라지면(읽지 않음만 등) 펼친 수를 다시 채운다', () => {
  const page = firstPage('all');
  pageEnd(ids(100), page, true);
  assert.equal(pageEnd(ids(100).filter((id) => id !== 'n29' && id !== 'n3'), page, true), 30);
});
