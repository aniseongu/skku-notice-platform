// 비공개 공고는 기기에 남은 사본이 있어도 화면에 본문을 내지 않는다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPublicBody } from '../src/platform-data.ts';
import { loadBodyCache, mergeBodySnapshot, saveBodyCache } from '../src/body-cache.ts';
import { publicRowToNotice } from '../src/deeplink.ts';

const old = { version: 1, id: 'linkareer-intern/1', summary: null, body: '옛 본문', body_html: '<p>옛 본문</p>',
  attachments: [], images: ['https://media-cdn.linkareer.com/a.png'], fetched_at: '2026-12-01T00:00:00Z' };

test('a private body read returns only the marker, even over a prefetched copy', async () => {
  const columns = [];
  const query = {
    select(value) { columns.push(value); return query; }, eq() { return query; }, limit() { return Promise.resolve({ data: [], error: null }); },
    maybeSingle() { return Promise.resolve({ data: { id: old.id, body: null, body_html: null, attachments: [], images: [], fetched_at: null, body_private: true }, error: null }); },
  };
  const calls = [];
  const client = { rpc(name, args) { calls.push([name, args.p_id]); return query; }, from() { return query; } };
  const result = await loadPublicBody(client, 'linkareer-intern', '1', undefined, old);
  assert.deepEqual(calls, [['get_notice_body', old.id]]);
  assert.equal(result.body_private, true);
  assert.equal(result.body, null);
  assert.deepEqual(result.images, []);
  assert.equal(mergeBodySnapshot(old, result), result, '옛 사본이 더 새로워 보여도 비공개 표시가 이긴다');
});

test('private copies are neither saved, loaded nor taken from an old prefetch row', async () => {
  const store = { get: async () => ({ version: 1, changedAt: null, savedAt: Date.now(), body: old }),
    mutate: async () => { throw new Error('private bodies are not written'); } };
  await saveBodyCache('u', { id: old.id }, old, () => true, store);
  assert.equal(await loadBodyCache('u', { id: old.id }, () => true, store), null);
  const row = { id: old.id, source_id: 'linkareer-intern', source_name: '링커리어', title: 't', category: null, url: 'https://linkareer.com/activity/1',
    posted_on: '2026-12-01', deadline: null, body: '옛 본문', body_html: '<p>옛 본문</p>', attachments: [{ name: 'a', url: 'https://x.test/a' }] };
  const hidden = publicRowToNotice(row).body;
  assert.deepEqual([hidden.body, hidden.body_html, hidden.attachments, hidden.body_private], [null, null, [], true]);
  const school = publicRowToNotice({ ...row, id: 'skku-notice01/1', source_id: 'skku-notice01' }).body;
  assert.equal(school.body, '옛 본문');
  assert.equal(school.body_private, undefined);
});
