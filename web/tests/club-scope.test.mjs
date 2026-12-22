import assert from 'node:assert/strict';
import test from 'node:test';
import { noticeKind } from '../src/notice-scope.ts';

test('동아리·학회 출처는 성대 공지나 인턴 공고가 아니라 club 보기에만 속한다', () => {
  const club = { id: 'club-campus', name: '동아리·학회', url: 'https://a.test', club: true };
  assert.equal(noticeKind(club), 'club');
  assert.equal(noticeKind({ ...club, external: true }), 'club');
  assert.equal(noticeKind({ id: 'skku-notice01', name: '성대 공지', url: 'https://a.test' }), 'all');
});
