import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeLatestNotices } from '../src/notice-delta.ts';

const n = (id, posted_on, first_seen = null, extra = {}) => ({ id, source_id: 's', posted_on, first_seen, title: id, ...extra });
const ids = (list) => list.map((x) => x.id);
const all = () => true;

test('new rows are merged by id in the database order (posted_on, first_seen, id descending)', () => {
  const current = [n('s/3', '2026-12-08', '2026-12-08T01:00:00Z'), n('s/1', '2026-12-01', '2026-12-01T01:00:00Z')];
  const latest = [n('s/9', '2026-12-09', '2026-12-09T01:00:00Z'), n('s/4', '2026-12-08', '2026-12-08T05:00:00Z')];
  assert.deepEqual(ids(mergeLatestNotices(current, latest, all)), ['s/9', 's/4', 's/3', 's/1']);
});

test('the same id takes the new row and is not duplicated', () => {
  const current = [n('s/1', '2026-12-01', null, { title: 'old' })];
  const merged = mergeLatestNotices(current, [n('s/1', '2026-12-01', null, { title: 'new' })], all);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, 'new');
});

test('hidden rows (expired, paused, AI-waiting) are not added and do not replace the existing row', () => {
  const current = [n('s/1', '2026-12-01', null, { title: 'old' })];
  const latest = [n('s/1', '2026-12-01', null, { title: 'new' }), n('s/2', '2026-12-09')];
  const merged = mergeLatestNotices(current, latest, (x) => x.id === 's/2');
  assert.deepEqual(merged.map((x) => `${x.id}:${x.title}`), ['s/2:s/2', 's/1:old']);
});

test('a null first_seen sorts first within the day, like Postgres descending order', () => {
  const merged = mergeLatestNotices([n('s/1', '2026-12-09', '2026-12-09T01:00:00Z')], [n('s/2', '2026-12-09', null)], all);
  assert.deepEqual(ids(merged), ['s/2', 's/1']);
});

test('does not mutate its inputs', () => {
  const current = [n('s/1', '2026-12-01')], latest = [n('s/2', '2026-12-09')];
  mergeLatestNotices(current, latest, all);
  assert.deepEqual(ids(current), ['s/1']);
  assert.deepEqual(ids(latest), ['s/2']);
});
