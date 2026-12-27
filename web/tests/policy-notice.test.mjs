import assert from 'node:assert/strict';
import test from 'node:test';
import { GATEWAY, policyPhase, policyTitle } from '../src/policy-notice.ts';

const at = (text) => Date.parse(text);
const OLD = '2026-12-01T00:00:00Z';

test('시행일(KST) 앞뒤로 시제가 갈리고, 시행일 뒤 60일이 지나면 끝난다', () => {
  assert.equal(policyPhase(OLD, at('2027-01-04T23:59:59+09:00')), 'upcoming');
  assert.equal(policyPhase(OLD, at('2027-01-05T00:00:00+09:00')), 'changed');
  assert.equal(policyPhase(OLD, at('2027-03-06T23:59:59+09:00')), 'changed');
  assert.equal(policyPhase(OLD, at('2027-03-07T00:00:00+09:00')), null);
});

test('배포일(KST)부터 만든 계정과 가입 시각을 모르는 계정은 빼놓는다', () => {
  const now = at('2026-12-28T00:00:00+09:00');
  assert.equal(policyPhase('2026-12-25T23:59:59+09:00', now), 'upcoming');
  assert.equal(policyPhase('2026-12-26T00:00:00+09:00', now), null);
  assert.equal(policyPhase(null, now), null);
  assert.equal(policyPhase('', now), null);
});

test('제목', () => {
  assert.equal(policyTitle('upcoming'), '1월 5일부터 약관·처리방침이 바뀌어요');
  assert.equal(policyTitle('changed'), '1월 5일부터 약관·처리방침이 바뀌었어요');
});

test('창구 안내는 자기 시행일과 배포일을 따른다', () => {
  const now = at('2026-12-27T12:00:00+09:00');
  assert.equal(GATEWAY.released, GATEWAY.effective);
  assert.equal(policyPhase('2026-12-27T23:59:59+09:00', now, GATEWAY), 'upcoming');
  assert.equal(policyPhase('2026-12-28T00:00:00+09:00', now, GATEWAY), null);
  assert.equal(policyPhase(OLD, at('2026-12-28T00:00:00+09:00'), GATEWAY), 'changed');
  assert.equal(policyTitle('upcoming', GATEWAY), '12월 28일부터 개인정보 처리방침이 바뀌어요');
});
