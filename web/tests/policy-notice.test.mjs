import assert from 'node:assert/strict';
import test from 'node:test';
import { GATEWAY, onServer, pendingPolicy, pendingServer, policyContent, policyPhase, SERVER } from '../src/policy-notice.ts';

const at = (text) => Date.parse(text);
const OLD = '2026-12-01T00:00:00Z';
const NOW = at('2027-01-02T00:00:00+09:00');
const SIGNUP = '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)이 필요합니다. 이미 가입한 계정은 그대로 씁니다';
const DECEMBER_CHANGES = [
  '권리침해를 신고하는 방법과 처리 절차가 생겼습니다',
  '만 14세 이상만 가입하고 쓸 수 있습니다',
  '맞춤 판정과 요약을 함께 요청할 때 AI 업체에 보내는 정보를 안내합니다',
];
const termsOnly = {
  title: '1월 1일부터 약관이 바뀌었습니다',
  items: [SIGNUP],
  showTerms: true,
  showPrivacy: false,
};

test('시행일(KST) 앞뒤로 시제가 갈리고, 시행일 뒤 60일이 지나면 끝난다', () => {
  const before = pendingPolicy(OLD, at('2026-12-31T23:59:59+09:00'), '2026-12-28');
  assert.equal(policyContent({ main: before, gateway: null }).title, '1월 1일부터 약관이 바뀝니다');
  assert.equal(pendingPolicy(OLD, at('2027-01-01T00:00:00+09:00'), null).phase, 'changed');
  assert.equal(pendingPolicy(OLD, at('2027-03-02T23:59:59+09:00'), null).phase, 'changed');
  assert.equal(pendingPolicy(OLD, at('2027-03-03T00:00:00+09:00'), null), null);
});

test('배포 다음 날부터 만든 계정, 가입 시각을 모르는 계정, 새 안내를 본 계정에는 표시하지 않는다', () => {
  assert.equal(pendingPolicy('2027-01-02T00:00:00+09:00', NOW, null), null);
  assert.equal(pendingPolicy(null, NOW, null), null);
  assert.equal(pendingPolicy('', NOW, null), null);
  assert.equal(pendingPolicy(OLD, NOW, '2027-01-01'), null);
});

test('12월 안내를 봤거나 그 대상이 아니었던 계정에는 약관 변경과 약관 링크만 표시한다', () => {
  assert.deepEqual(policyContent({ main: pendingPolicy(OLD, NOW, '2026-12-28'), gateway: null }), termsOnly);
  for (const joined of ['2026-12-29T00:00:00+09:00', '2027-01-01T23:59:59+09:00']) {
    assert.deepEqual(policyContent({ main: pendingPolicy(joined, NOW, null), gateway: null }), termsOnly);
  }
});

test('12월 안내 대상이었지만 아직 안 본 계정은 두 변경과 글 링크를 함께 본다', () => {
  for (const seen of [null, '2027-01-05']) {
    const main = pendingPolicy('2026-12-28T23:59:59+09:00', NOW, seen);
    assert.deepEqual(policyContent({ main, gateway: null }), {
      title: '약관·처리방침이 바뀌었습니다',
      items: [SIGNUP, ...DECEMBER_CHANGES],
      showTerms: true,
      showPrivacy: true,
    });
  }
});

test('창구 안내는 자기 시행일과 배포일을 따른다', () => {
  const now = at('2026-12-27T12:00:00+09:00');
  assert.notEqual(GATEWAY.version, '2026-12-28');
  assert.equal(policyPhase('2026-12-27T23:59:59+09:00', now, GATEWAY), 'changed');
  assert.equal(policyPhase('2026-12-28T00:00:00+09:00', now, GATEWAY), null);
  assert.equal(policyPhase(OLD, at('2026-12-28T00:00:00+09:00'), GATEWAY), 'changed');
  assert.deepEqual(policyContent({ main: null, gateway: 'changed' }), {
    title: '12월 27일부터 개인정보 처리방침이 바뀌었습니다',
    items: GATEWAY.changes,
    showTerms: false,
    showPrivacy: true,
  });
});

test('창구 안내를 함께 띄우면 두 글 링크를 보여 주고 12월 항목은 대상에게만 붙인다', () => {
  const gateway = policyPhase(OLD, NOW, GATEWAY);
  for (const seen of ['2026-12-28', null]) {
    const content = policyContent({ main: pendingPolicy(OLD, NOW, seen), gateway });
    assert.equal(content.title, '약관·처리방침이 바뀌었습니다');
    assert.deepEqual(content.items, [...GATEWAY.changes, SIGNUP, ...(seen ? [] : DECEMBER_CHANGES)]);
    assert.equal(content.showTerms, true);
    assert.equal(content.showPrivacy, true);
  }
});

test('OCI 서버 안내는 옮긴 날부터 기존 계정에 한 번 띄우고 처리방침을 연다', () => {
  assert.equal(pendingServer(OLD, at('2027-01-01T23:59:59+09:00'), null), null);
  assert.equal(pendingServer(OLD, NOW, null), 'changed');
  assert.equal(pendingServer('2027-01-02T23:59:59+09:00', NOW, null), 'changed');
  assert.equal(pendingServer('2027-01-03T00:00:00+09:00', NOW, null), null);
  assert.equal(pendingServer(OLD, NOW, SERVER.version), null);
  assert.equal(pendingServer(null, NOW, null), null);
  // 옮기기 전의 예정 안내를 본 계정에도 옮긴 사실을 한 번 알린다.
  assert.equal(pendingServer(OLD, NOW, '2027-01-02-server'), 'changed');
  assert.equal(onServer('https://skku-notice-db.asw3521.workers.dev'), true);
  assert.equal(onServer('https://puspyfotjyxyhchbiudi.supabase.co'), false);
  assert.equal(onServer(undefined), false);
  assert.deepEqual(policyContent({ main: null, gateway: null, server: 'changed' }), {
    title: '1월 2일부터 개인정보 처리방침이 바뀌었습니다', items: SERVER.changes, showTerms: false, showPrivacy: true });
  const both = policyContent({ main: pendingPolicy(OLD, NOW, '2026-12-28'), gateway: null, server: 'changed' });
  assert.deepEqual(both.items, [...SERVER.changes, SIGNUP]);
  assert.equal(both.showTerms && both.showPrivacy, true);
});
