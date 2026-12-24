import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 새 모집 글의 관리자 알림: 누구에게, 몇 번, 언제 가는지.
const migration = '20261224200000_club_admin_alerts.sql';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [admin, admin2, writer, other] = [1, 2, 3, 4].map(id);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};

async function build() {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text,
      metadata jsonb, version text default gen_random_uuid()::text, unique (bucket_id, name));
    alter table storage.objects enable row level security;
    grant usage on schema storage, auth to anon, authenticated, service_role;
    insert into auth.users(id) values ('${admin}'),('${admin2}'),('${writer}'),('${other}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql') && n < migration).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  return db;
}
const apply = async (db) => db.exec(await readFile(new URL(migration, dir), 'utf8'));
const device = (db, user, n = 1) => db.query(`insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret) values ($1,$2,repeat('p',87),repeat('a',22))`, [user, `https://fcm.googleapis.com/fcm/send/${user}/${n}`]);
const submit = (db, user, name, over = {}) => as(db, user, async () => (await rows(db,
  'select public.club_submit_recruitment(p_club_name => $1, p_category => $2, p_deadline => null, p_always_open => true, p_apply_url => null, p_instagram_url => null, p_summary => null, p_body => $3, p_title => $4) id',
  [name, 'central', over.body ?? '함께해요', over.title ?? `${name} 모집`]))[0].id);
const claim = async (db, now) => (await rows(db, 'select public.claim_club_admin_alerts(coalesce($1::timestamptz, statement_timestamp())) r', [now ?? null]))[0].r;
const mark = async (db, out, status = 'sent') => { for (const p of out.pushes) await db.query('select public.mark_club_admin_push($1,$2)', [p.claim_token, status]); };
const agePending = (db) => db.exec(`update public.club_admin_push_history set updated_at = updated_at - interval '31 minutes'`);
const EMPTY = { pushes: [], mail: [] };

test('admin alerts: only admins, once per post, grouped, never for posts before the migration or the admin’s own', async () => {
  const db = await build();
  try {
    await submit(db, writer, '예전동아리');
    await apply(db);
    await apply(db); // 다시 실행해도 된다
    await db.query('insert into public.admin_users(user_id) values ($1)', [admin]);
    await device(db, admin); await device(db, other); await device(db, writer);
    assert.deepEqual(await claim(db), EMPTY);
    await submit(db, admin, '관리자동아리');
    assert.deepEqual(await claim(db), EMPTY);
    const a = await submit(db, writer, '로봇동아리');
    const b = await submit(db, writer, '성경읽기', { body: '성경 공부' });
    const out = await claim(db);
    assert.equal(out.pushes.length, 1);
    assert.equal(out.pushes[0].user_id, admin);
    assert.deepEqual(out.pushes[0].posts.map((p) => [p.notice_id, p.name, p.category, p.flagged]), [[a, '로봇동아리', '중앙동아리', false], [b, '성경읽기', '중앙동아리', true]]);
    assert.doesNotMatch(JSON.stringify(out), /함께해요|성경 공부|0000000000-0000-0000-0000-000000000003/);
    assert.deepEqual(out.mail, []);
    await mark(db, out);
    await agePending(db);
    assert.deepEqual(await claim(db), EMPTY);
    // 같은 모집을 다시 올려도 다시 알리지 않는다.
    assert.equal(await submit(db, writer, '로봇동아리', { title: '새 제목' }), a);
    assert.deepEqual(await claim(db), EMPTY);
  } finally { await db.close(); }
});

test('admin alerts: removed admins, withdrawn and day-old posts, quiet hours', async () => {
  const db = await build();
  try {
    await apply(db);
    await db.query('insert into public.admin_users(user_id) values ($1),($2)', [admin, admin2]);
    await device(db, admin); await device(db, admin2);
    const withdrawn = await submit(db, writer, '내린동아리');
    await as(db, writer, () => db.query('select public.club_withdraw($1)', [withdrawn]));
    assert.deepEqual(await claim(db), EMPTY);
    await submit(db, writer, '오래된동아리');
    assert.deepEqual(await claim(db, new Date(Date.now() + 25 * 3600e3).toISOString()), EMPTY);
    await db.query('delete from public.admin_users where user_id=$1', [admin2]);
    const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Seoul' }).format(new Date()));
    const hh = (n) => `${String((n + 24) % 24).padStart(2, '0')}:00`;
    await db.query(`insert into public.user_preferences(user_id, quiet_start, quiet_end) values ($1,$2,$3)
      on conflict (user_id) do update set quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end`, [admin, hh(hour - 1), hh(hour + 2)]);
    assert.deepEqual(await claim(db), EMPTY, '조용한 시간에는 보내지도 메일로 돌리지도 않는다');
    await db.query('update public.user_preferences set quiet_start=null, quiet_end=null where user_id=$1', [admin]);
    const out = await claim(db);
    assert.deepEqual(out.pushes.map((p) => [p.user_id, p.posts.length]), [[admin, 1]]);
  } finally { await db.close(); }
});

test('admin alerts: mail only when there is no device or every send failed, and only once', async () => {
  const db = await build();
  try {
    await apply(db);
    await db.query('insert into public.admin_users(user_id) values ($1)', [admin]);
    const a = await submit(db, writer, '메일동아리');
    let out = await claim(db);
    assert.deepEqual(out.mail.map((m) => [m.notice_id, m.name]), [[a, '메일동아리']]);
    await db.query('select public.mark_club_admin_mail($1)', [[a]]);
    await device(db, admin);
    assert.deepEqual(await claim(db), EMPTY, '메일로 알린 글은 다시 보내지 않는다');
    await device(db, admin, 2);
    const b = await submit(db, writer, '실패동아리');
    out = await claim(db);
    assert.equal(out.pushes.length, 2);
    await db.query('select public.mark_club_admin_push($1,$2)', [out.pushes[0].claim_token, 'failed']);
    assert.deepEqual((await claim(db)).mail, [], '아직 결과를 모르는 기기가 있다');
    await db.query('select public.mark_club_admin_push($1,$2)', [out.pushes[1].claim_token, 'failed']);
    assert.deepEqual((await claim(db)).mail.map((m) => m.notice_id), [b]);
    await agePending(db);
    assert.equal((await claim(db)).pushes.length, 2, '30분 뒤에는 푸시를 다시 시도한다');
  } finally { await db.close(); }
});

test('admin alerts: worker functions are service_role only and the list is admin only', async () => {
  const db = await build();
  try {
    await apply(db);
    await db.query('insert into public.admin_users(user_id) values ($1)', [admin]);
    const flagged = await submit(db, writer, '교회모임', { body: '예배해요' });
    for (const sql of ['select public.claim_club_admin_alerts()', "select public.mark_club_admin_mail('{}')", 'select * from public.club_admin_alerts', 'select * from public.club_admin_push_history']) {
      await assert.rejects(as(db, admin, () => db.query(sql)), /permission denied/);
    }
    await assert.rejects(as(db, writer, () => db.query('select * from public.admin_list_new_club_posts()')), /admin_only/);
    const list = await as(db, admin, () => rows(db, 'select * from public.admin_list_new_club_posts()'));
    assert.deepEqual(list.map((r) => [r.notice_id, r.club_name, r.flagged, r.hidden]), [[flagged, '교회모임', true, true]]);
    await db.exec('set role service_role');
    assert.equal((await claim(db)).mail.length, 1);
    await db.exec('reset role');
  } finally { await db.close(); }
});
