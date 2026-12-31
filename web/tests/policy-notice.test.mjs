import assert from 'node:assert/strict';
import test from 'node:test';
import { GATEWAY, POLICY, policyPhase, policyTitle } from '../src/policy-notice.ts';

const at = (text) => Date.parse(text);
const OLD = '2026-12-01T00:00:00Z';

test('시행일(KST) 앞뒤로 시제가 갈리고, 시행일 뒤 60일이 지나면 끝난다', () => {
  assert.equal(policyPhase(OLD, at('2026-12-31T23:59:59+09:00')), 'upcoming');
  assert.equal(policyPhase(OLD, at('2027-01-01T00:00:00+09:00')), 'changed');
  assert.equal(policyPhase(OLD, at('2027-03-02T23:59:59+09:00')), 'changed');
  assert.equal(policyPhase(OLD, at('2027-03-03T00:00:00+09:00')), null);
});

test('배포 다음 날(KST)부터 만든 계정과 가입 시각을 모르는 계정은 빼놓는다', () => {
  const now = at('2027-01-02T00:00:00+09:00');
  assert.equal(policyPhase('2027-01-01T23:59:59+09:00', now), 'changed');
  assert.equal(policyPhase('2027-01-02T00:00:00+09:00', now), null);
  assert.equal(policyPhase(null, now), null);
  assert.equal(policyPhase('', now), null);
});

test('제목', () => {
  assert.equal(policyTitle('upcoming'), '1월 1일부터 약관·처리방침이 바뀌어요');
  assert.equal(policyTitle('changed'), '1월 1일부터 약관·처리방침이 바뀌었어요');
});

test('가입 조건과 지난 안내에서 이어지는 세 항목을 함께 보여 준다', () => {
  assert.equal(POLICY.version, '2027-01-01');
  assert.deepEqual(POLICY.changes.map(({ changed }) => changed), [
    '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)이 필요해요. 이미 가입한 계정은 그대로 써요',
    '권리침해를 신고하는 방법과 처리 절차가 생겼어요',
    '만 14세 이상만 가입하고 쓸 수 있어요',
    '맞춤 판정과 요약을 함께 요청할 때 AI 업체에 보내는 정보를 안내해요',
  ]);
});

test('창구 안내는 자기 시행일과 배포일을 따른다', () => {
  const now = at('2026-12-27T12:00:00+09:00');
  assert.notEqual(GATEWAY.version, '2026-12-28');
  assert.equal(policyPhase('2026-12-27T23:59:59+09:00', now, GATEWAY), 'changed');
  assert.equal(policyPhase('2026-12-28T00:00:00+09:00', now, GATEWAY), null);
  assert.equal(policyPhase(OLD, at('2026-12-28T00:00:00+09:00'), GATEWAY), 'changed');
  assert.equal(policyTitle('changed', GATEWAY), '12월 27일부터 개인정보 처리방침이 바뀌었어요');
});
