import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clubAlertMessage, shouldAskClubAlert, visibleClubSources } from '../src/club-entry.ts';

const sources = [{ id: 'cse-notice' }, { id: 'club-campus', club: true }, { id: 'club-federation', club: true }];

test('교내 동아리 게시판은 구독과 상관없이, 외부 연합은 받기를 켠 사람에게만 보인다', () => {
  assert.deepEqual(visibleClubSources(true, sources, []), ['club-campus']);
  assert.deepEqual(visibleClubSources(true, sources, ['club-federation']), ['club-campus', 'club-federation']);
  assert.deepEqual(visibleClubSources(false, sources, ['club-campus', 'club-federation']), []);
});

test('알림은 꺼져 있다고 아는 때에만 한 번 묻는다', () => {
  const base = { asked: false, online: true, hasBoard: true, subscriptionsReady: true, subscribed: true, notify: false, deviceRefused: false };
  assert.equal(shouldAskClubAlert(base), true);
  assert.equal(shouldAskClubAlert({ ...base, subscribed: false, notify: undefined }), true);
  for (const change of [{ asked: true }, { online: false }, { hasBoard: false }, { subscriptionsReady: false }, { notify: true }, { notify: undefined }, { deviceRefused: true }])
    assert.equal(shouldAskClubAlert({ ...base, ...change }), false, JSON.stringify(change));
});

test('누른 뒤의 말은 기기 알림 상태를 따른다', () => {
  assert.match(clubAlertMessage('on', ''), /켰습니다/);
  assert.match(clubAlertMessage('denied', ''), /막아 두었습니다/);
  assert.match(clubAlertMessage('unsupported', ''), /받을 수 없습니다/);
  assert.equal(clubAlertMessage('off', '저장 실패'), '저장 실패');
});
