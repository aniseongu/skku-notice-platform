import assert from 'node:assert/strict';
import test from 'node:test';
import { clubPlace } from '../src/club-kinds.ts';
import { clubLinks, clubOpError, clubSummary, matchClub, promoText, safeClubLink, mergeSameName, groupClubs } from '../src/club-directory-model.ts';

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
  assert.ok(matchClub(row, '알고리즘'));
  assert.ok(matchClub(row, ''));
  assert.ok(matchClub({ ...row, org: '기계공학부' }, '기계'));
  assert.ok(!matchClub(row, '요리'));
});

test('묶음 칸은 중앙(캠퍼스별)·단과대(학과는 그 단과대로)·학회·연합 순이고 빈 묶음은 없다', () => {
  const row = (id, kind, campus = null, org = null) => ({ id, name: `동아리${id}`, kind, campus, org, summary: '', links: [], op_summary: null, op_links: [] });
  const groups = groupClubs([row(1, 'academic'), row(2, 'college', null, '철학과'), row(3, 'central', '자과'), row(4, 'central', '인사'),
    row(5, 'college', null, '기계공학부'), row(6, 'college', null, '철학과'), row(7, 'central'), row(9, 'college', null, '문과대학'), row(10, 'college'), row(11, 'college', null, '모르는 소속')]);
  assert.deepEqual(groups.map((g) => [g.label, g.rows.map((r) => r.id)]), [
    ['중앙 · 인사캠', [4]], ['중앙 · 자과캠', [3]], ['중앙동아리', [7]], ['문과대학', [9, 2, 6]], ['공과대학', [5]], ['단과대 동아리', [10]], ['모르는 소속', [11]], ['학회', [1]]]);
  assert.deepEqual(groupClubs([row(8, 'federation')]).map((g) => g.label), ['외부 연합']);
});

test('홍보 문구는 틀에 값만 채우고 개인 정보를 넣지 않는다', () => {
  const text = promoText({ channel: 'everytime', club: '코딩 동아리', deadline: '2026-12-31T14:59:00+00:00', always: false, applyUrl: 'https://forms.gle/abc', pageUrl: 'https://skku-notice-platform.pages.dev/' });
  assert.match(text, /^\[코딩 동아리\] 신입 부원을 모집합니다/);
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
  assert.equal(clubOpError({ message: 'club_follow_limit' }), '알림은 동아리 100곳까지 받을 수 있습니다. 다른 동아리를 꺼 주세요');
  assert.match(clubOpError({ message: 'club_already_operator' }), /이미 운영진/);
  assert.match(clubOpError({ message: 'boom' }), /잠시 뒤/);
});

test('이름이 같은 동아리는 관심 등록한 쪽, 없으면 중앙을 남기고 모집 글을 모은다', () => {
  const row = (id, kind, name = 'HEVEN') => ({ id, name, kind, campus: null, org: null, summary: '', links: [], op_summary: null, op_links: [] });
  const open = new Map([[2, [{ noticeId: 'club-campus/1', status: 'open' }]]]);
  const none = mergeSameName([row(2, 'college'), row(1, 'central'), row(3, 'academic', '다른 곳')], [], open);
  assert.deepEqual(none.clubs.map((c) => [c.id, c.ids]), [[1, [2, 1]], [3, [3]]]);
  assert.equal(none.open.get(1).length, 1);
  assert.equal(mergeSameName([row(2, 'college'), row(1, 'central')], [2], open).clubs[0].id, 2);
});

test('교내 글은 교내와 분류, 외부 연합 글은 외부 연합만, 저장 탭은 동아리를 덧붙인다', () => {
  const campus = { source_id: 'club-campus', category: '단과대 동아리' };
  assert.deepEqual(clubPlace(campus), { source: '교내', category: '단과대 동아리' });
  assert.deepEqual(clubPlace({ source_id: 'club-campus', category: 'unknown' }), { source: '교내', category: null });
  assert.deepEqual(clubPlace({ source_id: 'club-federation', category: '연합 동아리' }), { source: '외부 연합', category: null });
  assert.equal(clubPlace(campus, true).source, '교내 동아리');
  assert.equal(clubPlace({ source_id: 'cse-notice', category: '학사' }), null);
});

test('검색은 띄어쓰기와 대소문자를 무시하고 칸을 넘어 잇지는 않는다', () => {
  const row = { name: '검도부', org: 'Art 대학', summary: '', op_summary: null };
  assert.equal(matchClub(row, '검도 부'), true);
  assert.equal(matchClub(row, ' art대학 '), true);
  assert.equal(matchClub(row, '부art'), false);
});
