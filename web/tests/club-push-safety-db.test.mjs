import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [op, follower, s1, s2, s3, admin] = [1, 2, 3, 4, 5, 9].map(id);
const FORM = 'https://forms.gle/abc123';
async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${op}','o@x.kr'),('${follower}','f@x.kr'),('${s1}','1@x.kr'),('${s2}','2@x.kr'),('${s3}','3@x.kr'),('${admin}','a@x.kr');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await autoApprove(db);
  await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
    insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x');
    insert into public.club_operators(club_id,user_id) select id, '${op}' from public.clubs;
    insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
      values ('${follower}','https://fcm.googleapis.com/fcm/send/f','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '3 days');
    insert into public.user_club_follows(user_id,club_id) select '${follower}', id from public.clubs;
    update public.user_club_follows set created_at = now() - interval '2 days';
    update public.user_source_subscriptions set notifications_enabled = false where source_id like 'club-%';`);
  return db;
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const pushes = async (db) => { await db.exec('set role service_role'); try { return (await db.query('select user_id, notice_id from public.list_notice_push_candidates(100)')).rows; } finally { await db.exec('reset role'); } };
const days = (n) => new Date(Date.now() + n * 86400e3).toISOString();

test('follower pushes: student submissions never, official posts yes, at most 2 per club per day', async () => {
  const db = await build();
  try {
    for (const [i, u] of [s1, s2, s3].entries())
      await as(db, u, () => db.query("select public.club_submit_recruitment('패거리',null,$1,false,$2,null,null)", [days(10 + i * 2), FORM]));
    assert.equal((await rows(db, "select count(*)::int n from public.notice_club_meta where origin='submitted'"))[0].n, 3);
    assert.deepEqual(await pushes(db), []);
    const club = (await rows(db, 'select id from public.clubs'))[0].id;
    const official = (d) => as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, days(d), FORM])).rows[0].id);
    const first = await official(20);
    assert.deepEqual((await pushes(db)).map((r) => r.notice_id), [first]);
    await official(21); await official(22);
    assert.equal((await pushes(db)).length, 2);
    // 공식 글이 신고·숨김으로 club-flagged에 가면 푸시도 없다
    await db.exec(`update public.platform_notices set source_id='club-flagged' where id='${first}'`);
    assert.ok(!(await pushes(db)).some((r) => r.notice_id === first));
  } finally { await db.close(); }
});

test('reports do not auto-hide official or blog posts; operator input is screened and re-flagged', async () => {
  const db = await build();
  try {
    const club = (await rows(db, 'select id from public.clubs'))[0].id;
    const nid = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,$4) id', [club, days(10), FORM, '신입 모집 010-1234-5678 https://x.kr'])).rows[0].id);
    assert.equal((await rows(db, 'select body from public.platform_notices where id=$1', [nid]))[0].body, '신입 모집');
    for (const u of [s1, s2, s3]) await as(db, u, () => db.query('select public.club_report($1)', [nid])); // 신고는 받지만 자동으로 숨기지 않는다(review 테스트에서 확인)
    await db.exec(`select public.club_upsert_posts('[{"origin":"blog","origin_post_id":"77","article_no":"77","title":"패거리 모집","url":"https://blog.naver.com/a/1","club_id":${club},"category":"central","apply_url":"https://blog.naver.com/a/1"}]'::jsonb)`);
    await as(db, s1, () => db.query("select public.club_report('club-campus/77')"));
    // 요약에 종교 말이 들어가면 동아리와 열린 글이 숨겨지고, 이후 공식 글은 club-flagged로 간다
    await as(db, op, () => db.query("select public.club_update_profile($1,'기독교 선교 동아리예요','[]')", [club]));
    assert.equal((await rows(db, 'select source_id from public.platform_notices where id=$1', [nid]))[0].source_id, 'club-flagged');
    const again = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, days(30), FORM])).rows[0].id);
    assert.equal((await rows(db, 'select source_id from public.platform_notices where id=$1', [again]))[0].source_id, 'club-flagged');
    assert.deepEqual(await pushes(db), []);
    await as(db, s1, async () => assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [again]))[0].n, 0));
  } finally { await db.close(); }
});

test('posts without deadline or always-open flag close 60 days after first seen', async () => {
  const db = await build();
  try {
    const club = (await rows(db, 'select id from public.clubs'))[0].id;
    await db.exec(`select public.club_upsert_posts('[{"origin":"blog","origin_post_id":"5","article_no":"5","title":"패거리 모집","url":"https://blog.naver.com/a/5","club_id":${club},"category":"central","apply_url":"https://blog.naver.com/a/5"}]'::jsonb)`);
    const st = () => as(db, follower, async () => (await rows(db, "select status from public.club_notice_status where notice_id='club-campus/5'"))[0].status);
    assert.equal(await st(), 'open');
    await db.exec("update public.platform_notices set first_seen = now() - interval '61 days' where id='club-campus/5'");
    assert.equal(await st(), 'closed');
    await db.exec('set role service_role');
    assert.equal((await db.query('select public.club_sweep_open_posts() r')).rows[0].r.closed, 1);
    await db.exec('reset role');
    assert.equal((await rows(db, "select closed_via from public.notice_club_meta where notice_id='club-campus/5'"))[0].closed_via, 'deadline');
  } finally { await db.close(); }
});
