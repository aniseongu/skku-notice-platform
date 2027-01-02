import test from 'node:test';
import assert from 'node:assert/strict';
import { BACKUP_ORIGIN, loadBackupFeed, loadBackupNotice } from '../src/public-backup.ts';

const reply = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
const row = { id: 'cse-notice/1', source_id: 'cse-notice', source_name: '소프트웨어학과', external: false, title: '제목', category: null,
  url: 'https://cse.skku.edu/1', posted_on: '2027-01-01', deadline: null, body: '본문', body_html: '<p>본문</p>', attachments: [], coop: false, body_private: false, fetched_at: '2027-01-01T00:00:00Z' };

test('backup feed accepts only a complete feed and never throws', async () => {
  const feed = { version: 1, generated_at: '2027-01-01T00:00:00Z', sources: [{ id: 'a', name: 'A', url: 'https://a' }], notices: [{ id: 'a/1' }] };
  assert.deepEqual(await loadBackupFeed(reply(feed)), feed);
  assert.equal(await loadBackupFeed(reply({ ...feed, notices: [] })), null);
  assert.equal(await loadBackupFeed(reply('x')), null);
  assert.equal(await loadBackupFeed(reply({}, 404)), null);
  assert.equal(await loadBackupFeed(async () => { throw new TypeError('offline'); }), null);
});

test('backup notice checks the id, keeps its collection time and hides private bodies', async () => {
  const asked = [];
  const found = await loadBackupNotice('cse-notice/1', async (url, init) => { asked.push([url, init.credentials]); return new Response(JSON.stringify(row)); });
  assert.deepEqual(asked, [[`${BACKUP_ORIGIN}/v1/n/cse-notice/1.json`, 'omit']]);
  assert.equal(found.body.body, '본문');
  assert.equal(found.body.fetched_at, row.fetched_at);
  assert.equal(await loadBackupNotice('../secret', () => { throw new Error('must not be asked'); }), null);
  assert.equal(await loadBackupNotice('cse-notice/2', reply(row)), null);
  assert.equal(await loadBackupNotice('cse-notice/1', reply({ ...row, expires_at: '2020-01-01T00:00:00Z' })), null, 'expired since the copy was made');
  assert.equal((await loadBackupNotice('cse-notice/1', reply({ ...row, body_private: true }))).body.body, null);
  const closed = { ...row, deadline: '2020-01-01T00:00:00Z' };
  assert.equal(await loadBackupNotice('cse-notice/1', reply({ ...closed, coop: true })), null, 'a closed placement is hidden like in the list');
  assert.ok(await loadBackupNotice('cse-notice/1', reply(closed)), 'an ordinary notice stays after its deadline');
  assert.equal(await loadBackupNotice('jasoseol-intern/1', reply({ ...row, id: 'jasoseol-intern/1', source_id: 'jasoseol-intern' })), null, 'a paused board is hidden');
});
