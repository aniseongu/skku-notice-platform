import assert from 'node:assert/strict';
import test from 'node:test';
import { fitSize, uploadClubPhotos } from '../src/club-photo.ts';

function fake({ uploads = [], confirms = [], reserves = [] } = {}) {
  const calls = [];
  let n = 0;
  return {
    calls,
    client: {
      rpc: async (name, args) => {
        calls.push([name, args.p_path ?? args.p_mime]);
        if (name === 'club_media_reserve') return reserves.shift() ?? { data: `p${++n}.jpg`, error: null };
        return confirms.shift() ?? { error: null };
      },
      storage: { from: (bucket) => ({ upload: async (path, _blob, options) => { calls.push([bucket, path, options.upsert]); return uploads.shift() ?? { error: null }; } }) },
    },
  };
}
const photos = (count) => Array.from({ length: count }, (_, id) => ({ id, blob: {}, preview: '' }));

test('fitSize keeps the long edge within the limit and never enlarges', () => {
  assert.deepEqual(fitSize(4000, 3000, 1280), { width: 1280, height: 960 });
  assert.deepEqual(fitSize(300, 200, 1280), { width: 300, height: 200 });
});

test('reserve, upload without overwrite, confirm; a retry sends only the photos that failed', async () => {
  const list = photos(2);
  const first = fake({ uploads: [{ error: null }, { error: { message: 'Failed to fetch' } }] });
  const result = await uploadClubPhotos(first.client, 'club-campus/1', list, () => true);
  assert.deepEqual(result, { failed: 1, message: '연결을 확인하고 다시 시도해 주세요', retry: true });
  assert.deepEqual(first.calls.slice(0, 3), [['club_media_reserve', 'image/jpeg'], ['club-media', 'p1.jpg', false], ['club_media_confirm', 'p1.jpg']]);
  // 두 번째는 발급받은 이름을 다시 쓰고, 이미 올라간 객체는 확정만 한다.
  const second = fake({ confirms: [{ error: { message: 'club_media_missing' } }], uploads: [{ error: { statusCode: '409', message: 'The resource already exists' } }] });
  assert.equal((await uploadClubPhotos(second.client, 'club-campus/1', list, () => true)).failed, 0);
  assert.deepEqual(second.calls, [['club_media_confirm', 'p2.jpg'], ['club-media', 'p2.jpg', false], ['club_media_confirm', 'p2.jpg']]);
});

test('an expired name is dropped, a final refusal stops, and a closed sheet sends nothing more', async () => {
  const list = photos(1);
  await uploadClubPhotos(fake({ confirms: [{ error: { message: 'club_media_expired' } }] }).client, 'n', list, () => true);
  assert.equal(list[0].path, undefined);
  const full = fake({ reserves: [{ data: null, error: { message: 'club_media_post_full' } }] });
  const stopped = await uploadClubPhotos(full.client, 'n', photos(3), () => true);
  assert.equal(stopped.retry, false);
  assert.equal(stopped.failed, 3);
  assert.equal(full.calls.length, 1);
  let alive = true;
  const closed = fake();
  closed.client.rpc = async (name) => { closed.calls.push([name]); alive = false; return { data: 'x.jpg', error: null }; };
  await uploadClubPhotos(closed.client, 'n', photos(2), () => alive);
  assert.deepEqual(closed.calls, [['club_media_reserve']]);
});

test('a retry with a name confirms first and uploads only when the object is missing', async () => {
  const list = photos(1); list[0].path = 'p-x.jpg';
  const sent = fake();
  assert.equal((await uploadClubPhotos(sent.client, 'n', list, () => true)).failed, 0);
  assert.deepEqual(sent.calls, [['club_media_confirm', 'p-x.jpg']]);
  const again = photos(1); again[0].path = 'p-y.jpg';
  const missing = fake({ confirms: [{ error: { message: 'club_media_missing' } }] });
  assert.equal((await uploadClubPhotos(missing.client, 'n', again, () => true)).failed, 0);
  assert.deepEqual(missing.calls, [['club_media_confirm', 'p-y.jpg'], ['club-media', 'p-y.jpg', false], ['club_media_confirm', 'p-y.jpg']]);
});
