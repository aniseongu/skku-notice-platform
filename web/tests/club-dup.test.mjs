import assert from 'node:assert/strict';
import test from 'node:test';
import { dropDuplicates, groupMates } from '../src/dup-notices.ts';

const n = (id, source, over = {}) => ({ id, source_id: source, article_no: id, title: '같은 모집', url: 'https://a.test', posted_on: '2026-12-20', pinned: false, first_seen: '2026-12-20T09:00:00+09:00', dup_key: 'same', ...over });
const isClub = (notice) => notice.source_id.startsWith('club-');

test('동아리 글과 학교 공지는 서로 가리지 않는다', () => {
  const school = n('skku-notice01/1', 'skku-notice01', { first_seen: '2026-12-20T10:00:00+09:00' });
  const club = n('club-campus/1', 'club-campus');   // 더 먼저 감지됐어도 학교 공지를 숨기지 않는다
  assert.deepEqual(dropDuplicates([school, club], isClub).map((x) => x.id).sort(), ['club-campus/1', 'skku-notice01/1']);
  assert.equal(groupMates([school, club], isClub).size, 0);
  // 구분하지 않으면 늦은 쪽이 가려진다(옛 동작): 시험이 실제로 규칙을 확인하는지 보여 준다.
  assert.equal(dropDuplicates([school, club]).length, 1);
});

test('같은 종류끼리는 지금처럼 묶는다', () => {
  const a = n('club-campus/1', 'club-campus'), b = n('club-federation/1', 'club-federation', { first_seen: '2026-12-20T11:00:00+09:00' });
  assert.deepEqual(dropDuplicates([a, b], isClub).map((x) => x.id), ['club-campus/1']);
  const s1 = n('skku-notice01/1', 'skku-notice01'), s2 = n('cse-notice/1', 'cse-notice', { first_seen: '2026-12-20T11:00:00+09:00' });
  assert.deepEqual(dropDuplicates([s1, s2], isClub).map((x) => x.id), ['skku-notice01/1']);
});
