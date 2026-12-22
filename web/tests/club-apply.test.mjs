import assert from 'node:assert/strict';
import test from 'node:test';
import { safeApplyUrl, safeEverytimeUrl } from '../src/club-apply.ts';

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

test('에브리타임 원글은 everytime.kr 정확히 일치할 때만 연다', () => {
  assert.equal(safeEverytimeUrl('https://everytime.kr/418760/v/423685356'), 'https://everytime.kr/418760/v/423685356');
  for (const bad of ['https://everytime.kr.evil.com/1', 'https://evil.com/everytime.kr', 'http://everytime.kr/1', 'https://everytime.kr@evil.com/1', 'https://a.everytime.kr/1', '']) {
    assert.equal(safeEverytimeUrl(bad), null, bad);
  }
});
