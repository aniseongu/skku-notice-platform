import assert from 'node:assert/strict';
import test from 'node:test';
import { CLUB_NAME_MAX, CLUB_SUMMARY_MAX, EMPTY_CLUB_FORM, clubErrorMessage, deadlineIso, safeApplyUrl, safeInstagramUrl, safeOriginUrl, validateClubForm } from '../src/club-apply.ts';

test('지원서 주소는 허용한 폼 사이트만 연다', () => {
  for (const ok of ['https://forms.gle/abc123', 'https://docs.google.com/forms/d/e/1FAIpQLSx/viewform', 'https://forms.office.com/r/abc', 'https://form.naver.com/response/xyz', 'https://tally.so/r/abc', 'https://club.typeform.com/to/abc']) {
    assert.equal(safeApplyUrl(ok), new URL(ok).href, ok);
  }
});

test('속이는 주소와 허용하지 않은 주소는 거절한다', () => {
  for (const bad of ['https://forms.gle@evil.com/x', 'https://docs.google.com.evil.com/forms/x', 'https://docs.google.com/url?q=https://evil.com',
    'https://naver.me/x', 'http://forms.gle/abc', 'https://forms.gle:8443/abc', 'https://user:pw@forms.gle/abc', 'javascript:alert(1)',
    'https://evil.com/forms.gle', 'https://typeform.com.evil.com/x', 'https://faketypeform.com/x', '', null, undefined, 'not a url']) {
    assert.equal(safeApplyUrl(bad), null, String(bad));
  }
});

test('원문 주소는 인스타그램 게시물과 네이버 블로그·티스토리만 연다', () => {
  for (const ok of ['https://www.instagram.com/p/Cabc123_-x/', 'https://www.instagram.com/reel/Cabc123/', 'https://blog.naver.com/club/223', 'https://club.tistory.com/12', 'https://everytime.kr/418760/v/1']) {
    assert.equal(safeOriginUrl(ok), new URL(ok).href, ok);
  }
  for (const bad of ['https://instagram.com/p/Cabc123/', 'https://www.instagram.com.evil.com/p/Cabc123/', 'https://www.instagram.com/club/', 'https://www.instagram.com/p/Cabc123/?x=1',
    'https://evil.com/blog.naver.com', 'https://blog.naver.com.evil.com/1', 'https://tistory.com/1', 'https://naver.me/abc', 'http://blog.naver.com/1', 'https://everytime.kr.evil.com/418760/v/1', 'http://everytime.kr/418760/v/1', '', null]) {
    assert.equal(safeOriginUrl(bad), null, String(bad));
  }
  assert.equal(safeInstagramUrl('https://instagram.com/p/Cabc123/'), null);
});

const future = (days) => new Date(Date.now() + days * 86_400_000 + 9 * 3600_000).toISOString().slice(0, 10);
const form = (patch = {}) => ({ ...EMPTY_CLUB_FORM, name: '시험동아리', deadline: future(7), ...patch });

test('올리기 입력 검사는 서버 허용 목록과 같은 기준으로 거절한다', () => {
  assert.deepEqual(validateClubForm(form()), {});
  assert.deepEqual(validateClubForm(form({ alwaysOpen: true, deadline: '' })), {});
  assert.ok(validateClubForm(form({ name: ' ' })).name);
  assert.ok(validateClubForm(form({ name: '가' })).name);
  assert.ok(validateClubForm(form({ name: 'a'.repeat(CLUB_NAME_MAX + 1) })).name);
  assert.ok(validateClubForm(form({ name: '<b>동아리' })).name);
  assert.ok(validateClubForm(form({ deadline: '' })).deadline);
  assert.ok(validateClubForm(form({ deadline: '2020-01-01' })).deadline);
  assert.ok(validateClubForm(form({ deadline: future(500) })).deadline);
  for (const bad of ['https://forms.gle@evil.com/x', 'https://naver.me/abc', 'http://forms.gle/a', 'https://evil.com/forms.gle']) {
    assert.ok(validateClubForm(form({ applyUrl: bad })).applyUrl, bad);
  }
  assert.equal(validateClubForm(form({ applyUrl: 'https://forms.gle/abc' })).applyUrl, undefined);
  for (const bad of ['https://instagram.com/p/Cabc123/', 'https://www.instagram.com/p/Cabc123/?igsh=1', 'https://evil.com/www.instagram.com/p/Cabc123/']) {
    assert.ok(validateClubForm(form({ instagramUrl: bad })).instagramUrl, bad);
  }
  assert.equal(validateClubForm(form({ instagramUrl: 'https://www.instagram.com/reel/Cabc123/' })).instagramUrl, undefined);
  assert.ok(validateClubForm(form({ summary: 'a'.repeat(CLUB_SUMMARY_MAX + 1) })).summary);
  assert.ok(validateClubForm(form({ summary: '<script>' })).summary);
});

test('마감일은 한국 시간 밤 11시 59분으로 바꾸고 서버 오류는 쉬운 말로 바꾼다', () => {
  assert.equal(deadlineIso('2027-01-31'), '2027-01-31T23:59:00+09:00');
  assert.equal(deadlineIso('2027-13-40'), null);
  assert.match(clubErrorMessage({ message: 'club_rate_limited' }), /내일/);
  assert.match(clubErrorMessage({ message: 'club_invalid_input' }), /확인/);
  assert.match(clubErrorMessage(null), /다시/);
});
