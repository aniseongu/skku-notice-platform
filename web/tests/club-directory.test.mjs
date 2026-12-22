import assert from 'node:assert/strict';
import test from 'node:test';
import { clubLinks, clubOpError, clubSummary, matchClub, promoText, safeClubLink } from '../src/club-directory-model.ts';

test('공식 채널 링크는 종류별 호스트와 경로 모양만 연다', () => {
  assert.equal(safeClubLink('instagram', 'https://www.instagram.com/skku_club/'), 'https://www.instagram.com/skku_club/');
  assert.equal(safeClubLink('linktree', 'https://linktr.ee/skkuclub'), 'https://linktr.ee/skkuclub');
  assert.equal(safeClubLink('blog', 'https://blog.naver.com/skkuclub'), 'https://blog.naver.com/skkuclub');
  assert.equal(safeClubLink('blog', 'https://skkuclub.tistory.com/'), 'https://skkuclub.tistory.com/');
  assert.equal(safeClubLink('homepage', 'https://club.skku.edu/intro'), 'https://club.skku.edu/intro');
  for (const [type, bad] of [
    ['instagram', 'https://instagram.com/skku_club/'], ['instagram', 'https://www.instagram.com.evil.com/skku/'], ['instagram', 'https://www.instagram.com/p/Cabc123/'],
    ['instagram', 'http://www.instagram.com/skku_club/'], ['instagram', 'https://user@www.instagram.com/skku_club/'], ['instagram', 'https://www.instagram.com/skku_club/?a=1'],
    ['linktree', 'https://linktr.ee.evil.com/a'], ['blog', 'https://blog.naver.com.evil.com/abc'], ['homepage', 'javascript:alert(1)'], ['homepage', 'https://localhost/'],
    ['homepage', 'https://club.skku.edu:8080/'], ['unknown', 'https://example.com/'], ['homepage', 'https://exa mple.com/'],
  ]) assert.equal(safeClubLink(type, bad), null, `${type} ${bad}`);
});

test('운영진 링크가 열리면 그것을 먼저 쓰고 못 열면 학교 목록 링크를 쓴다', () => {
  const school = [{ type: 'instagram', url: 'https://www.instagram.com/school/' }];
  const own = [{ type: 'instagram', url: 'https://www.instagram.com/own/' }, { type: 'homepage', url: 'javascript:x' }];
  assert.deepEqual(clubLinks({ links: school, op_links: own }).map((l) => [l.label, l.href]), [['인스타그램', 'https://www.instagram.com/own/']]);
  assert.deepEqual(clubLinks({ links: school, op_links: [{ type: 'blog', url: 'http://bad' }] }).map((l) => l.href), ['https://www.instagram.com/school/']);
});

test('소개는 운영진 글이 먼저이고 검색은 이름·소속·소개와 분류로 거른다', () => {
  assert.equal(clubSummary({ summary: '학교 소개', op_summary: '운영진 소개' }), '운영진 소개');
  assert.equal(clubSummary({ summary: '학교 소개', op_summary: null }), '학교 소개');
  const row = { id: 1, name: '코딩 동아리', kind: 'central', campus: '자과', org: null, summary: '알고리즘 스터디', links: [], op_summary: null, op_links: [] };
  assert.ok(matchClub(row, '알고리즘', 'all'));
  assert.ok(matchClub(row, '', 'central'));
  assert.ok(!matchClub(row, '', 'academic'));
  assert.ok(!matchClub(row, '요리', 'all'));
});

test('홍보 문구는 틀에 값만 채우고 개인 정보를 넣지 않는다', () => {
  const text = promoText({ channel: 'everytime', club: '코딩 동아리', deadline: '2026-12-31T14:59:00+00:00', always: false, applyUrl: 'https://forms.gle/abc', pageUrl: 'https://skku-notice-platform.pages.dev/' });
  assert.match(text, /^\[코딩 동아리\] 신입 부원을 모집해요/);
  assert.match(text, /모집 기간: ~ 12월 31일까지/);
  assert.match(text, /지원 링크: https:\/\/forms\.gle\/abc/);
  assert.match(text, /성공 앱에서 알림 받기: https:\/\/skku-notice-platform\.pages\.dev\//);
  assert.doesNotMatch(text, /#/);
  const insta = promoText({ channel: 'instagram', club: 'A', deadline: null, always: true, applyUrl: null, pageUrl: 'https://x.dev/' });
  assert.match(insta, /상시 모집/);
  assert.match(insta, /#동아리/);
  assert.doesNotMatch(insta, /지원 링크/);
});

test('서버 오류는 고칠 방법이 보이는 문구로 바뀐다', () => {
  assert.match(clubOpError({ message: 'club_follow_limit' }), /100개/);
  assert.match(clubOpError({ message: 'club_already_operator' }), /이미 운영진/);
  assert.match(clubOpError({ message: 'boom' }), /잠시 뒤/);
});
