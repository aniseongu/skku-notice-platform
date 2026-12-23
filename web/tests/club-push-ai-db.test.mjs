import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 동아리 알림: AI 판정은 소리와 '수정됨' 알림을 만들지 않고, 관련 없음이면 보내지 않는다.
const dir = new URL('../../supabase/migrations/', import.meta.url);
const [board, follower] = [1, 2].map((n) => `00000000-0000-0000-0000-00000000000${n}`);

async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${board}','a@x.kr'),('${follower}','b@x.kr');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x');
    insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
      select u, 'https://fcm.googleapis.com/fcm/send/' || u, '${'A'.repeat(87)}', '${'A'.repeat(22)}', now() - interval '5 days'
      from unnest(array['${board}','${follower}']::uuid[]) u;
    delete from public.user_source_subscriptions where source_id like 'club-%';
    insert into public.user_source_subscriptions(user_id,source_id,notifications_enabled,created_at)
      values ('${board}','club-campus',true, now() - interval '5 days');
    insert into public.user_club_follows(user_id,club_id) select '${follower}', id from public.clubs;
    update public.user_club_follows set created_at = now() - interval '5 days';
    insert into public.user_preferences(user_id,keywords) select u, array['코딩'] from unnest(array['${board}','${follower}']::uuid[]) u
      on conflict (user_id) do update set keywords = excluded.keywords;`);
  return db;
}
const post = (db, n, title = '신입 모집') => db.exec(`
  insert into public.platform_notices(id,source_id,article_no,title,category,url,posted_on,first_seen,fetched_at,body)
    values ('club-campus/${n}','club-campus','${n}','${title}','동아리','https://x.kr/${n}',current_date, now() - interval '2 days', now(), '본문');
  insert into public.notice_club_meta(notice_id,club_id,category,origin,origin_post_id)
    select 'club-campus/${n}', id, 'central', 'blog', '${n}' from public.clubs;`);
const judge = (db, n, verdict) => db.exec(`
  insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model)
    select u, 'club-campus/${n}', '${verdict}', '지원할 수 있어요', 'm' from unnest(array['${board}','${follower}']::uuid[]) u`);
const sent = async (db) => (await db.query('select user_id, notice_id, silent, kind from public.notice_push_eligible order by notice_id, user_id, kind')).rows;
// 게시판 구독자는 키워드 규칙을 따르고, 관심 동아리로 받은 새 모집 글은 항상 소리.
const both = (n, silent, kind = 'new_notice') => [board, follower].map((user_id) => ({ user_id, notice_id: `club-campus/${n}`, silent: user_id === follower && kind === 'new_notice' ? false : silent, kind }));

for (const [name, verdict, title, silent] of [
  ['relevant stays silent', 'relevant', '신입 모집', true],
  ['maybe stays silent', 'maybe', '신입 모집', true],
  ['no judgment stays silent', null, '신입 모집', true],
  ['a keyword match is audible', 'relevant', '코딩 신입 모집', false],
]) {
  test(`club push, board (follow always audible): ${name}`, async () => {
    const db = await build();
    try {
      await post(db, 1, title);
      if (verdict) await judge(db, 1, verdict);
      assert.deepEqual(await sent(db), both(1, silent));
    } finally { await db.close(); }
  });
}

test('club push: not_relevant sends nothing and does not use up the follow cap', async () => {
  const db = await build();
  try {
    await post(db, 1, '코딩 신입 모집'); await post(db, 2); await post(db, 3);
    await judge(db, 1, 'not_relevant');
    assert.deepEqual((await sent(db)).map((r) => [r.user_id, r.notice_id]),
      [2, 3].flatMap((n) => [board, follower].map((u) => [u, `club-campus/${n}`])));
  } finally { await db.close(); }
});

test('club push: the verdict alone never makes a changed alert, saved posts alert silently', async () => {
  const db = await build();
  try {
    await post(db, 1);
    await judge(db, 1, 'relevant');
    await db.exec("update public.platform_notices set changed_at = now(), change_kind = '본문' where id = 'club-campus/1'");
    const changed = async () => (await sent(db)).filter((r) => r.kind === 'changed');
    assert.deepEqual(await changed(), []);
    await db.exec(`insert into public.user_notice_states(user_id,notice_id,is_saved) values ('${board}','club-campus/1',true)`);
    assert.deepEqual(await changed(), [{ user_id: board, notice_id: 'club-campus/1', silent: true, kind: 'changed' }]);
    await db.exec("update public.user_notice_judgments set verdict = 'not_relevant'");
    assert.deepEqual(await sent(db), []);
  } finally { await db.close(); }
});

test('club push: a student submission from a followed club gets no follow treatment', async () => {
  const db = await build();
  try {
    await post(db, 1, '신입 모집');
    // 게시판 구독자도 같은 동아리를 관심 동아리로 두고, 학교 공지 알림은 꺼 둔다.
    await db.exec(`insert into public.user_club_follows(user_id,club_id) select '${board}', id from public.clubs;
      update public.user_club_follows set created_at = now() - interval '5 days';
      update public.user_preferences set notify_school_notices = false where user_id = '${board}';
      update public.notice_club_meta set origin = 'submitted', official = false where notice_id = 'club-campus/1';`);
    assert.deepEqual(await sent(db), []);
    // 같은 글이 운영진 공식 글이면 관심 동아리로 소리 알림을 받는다.
    await db.exec(`update public.notice_club_meta set official = true where notice_id = 'club-campus/1';`);
    assert.deepEqual((await sent(db)).map((r) => [r.user_id, r.silent]), [[board, false], [follower, false]]);
  } finally { await db.close(); }
});
