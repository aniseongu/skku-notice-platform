import assert from 'node:assert/strict';
import test from 'node:test';
import { GATEWAY, policyPhase, policyTitle } from '../src/policy-notice.ts';

const at = (text) => Date.parse(text);
const OLD = '2026-12-01T00:00:00Z';

test('시행일(KST) 앞뒤로 시제가 갈리고, 시행일 뒤 60일이 지나면 끝난다', () => {
  assert.equal(policyPhase(OLD, at('2026-12-27T23:59:59+09:00')), 'upcoming');
  assert.equal(policyPhase(OLD, at('2026-12-28T00:00:00+09:00')), 'changed');
  assert.equal(policyPhase(OLD, at('2027-02-26T23:59:59+09:00')), 'changed');
  assert.equal(policyPhase(OLD, at('2027-02-27T00:00:00+09:00')), null);
});

test('배포 다음 날(KST)부터 만든 계정과 가입 시각을 모르는 계정은 빼놓는다', () => {
  const now = at('2026-12-28T00:00:00+09:00');
  assert.equal(policyPhase('2026-12-28T23:59:59+09:00', now), 'changed');
  assert.equal(policyPhase('2026-12-29T00:00:00+09:00', now), null);
  assert.equal(policyPhase(null, now), null);
  assert.equal(policyPhase('', now), null);
});

test('제목', () => {
  assert.equal(policyTitle('upcoming'), '12월 28일부터 약관·처리방침이 바뀌어요');
  assert.equal(policyTitle('changed'), '12월 28일부터 약관·처리방침이 바뀌었어요');
});

test('창구 안내는 자기 시행일과 배포일을 따른다', () => {
  const now = at('2026-12-27T12:00:00+09:00');
  assert.notEqual(GATEWAY.version, '2026-12-28');
  assert.equal(policyPhase('2026-12-27T23:59:59+09:00', now, GATEWAY), 'changed');
  assert.equal(policyPhase('2026-12-28T00:00:00+09:00', now, GATEWAY), null);
  assert.equal(policyPhase(OLD, at('2026-12-28T00:00:00+09:00'), GATEWAY), 'changed');
  assert.equal(policyTitle('changed', GATEWAY), '12월 27일부터 개인정보 처리방침이 바뀌었어요');
});
