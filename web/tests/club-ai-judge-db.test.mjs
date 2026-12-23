import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const [u1, u2] = [1, 2].map((n) => `00000000-0000-0000-0000-00000000000${n}`);

async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${u1}','a@x.kr'),('${u2}','b@x.kr');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x'),('연합 스터디','federation','https://x')`);
  return db;
}
const ids = async (db, sql, params) => (await db.query(sql, params)).rows.map((r) => r.id).sort();

test('club posts enter my judgment queue, and list and push wait for the same AI', async () => {
  const db = await build();
  try {
    const club = async (name) => (await db.query('select id from public.clubs where name=$1', [name])).rows[0].id;
    const mine = await club('패거리');
    await db.exec(`
      insert into public.user_byok_keys(user_id,ciphertext,key_hint) values
        ('${u1}','${'A'.repeat(64)}','abcd'),('${u2}','${'A'.repeat(64)}','abcd');
      delete from public.user_source_subscriptions where source_id like 'club-%';
      insert into public.user_source_subscriptions(user_id,source_id,notifications_enabled) values ('${u1}','club-campus',false);
      insert into public.user_club_follows(user_id,club_id) values ('${u1}', ${mine});`);
    const post = (id, src, clubId = null, meta = {}) => db.exec(`
      insert into public.platform_notices(id,source_id,article_no,title,category,url,posted_on,first_seen,fetched_at,body,deadline)
        values ('${src}/${id}','${src}','${id}','모집 ${id}','동아리','https://x.kr/${id}',current_date, now(), now(), 'Recruiting new members for our coding study group this semester', now() + interval '5 days');
      insert into public.notice_club_meta(notice_id,club_id,category,flagged,origin,origin_post_id,closed_at,closed_via)
        values ('${src}/${id}', ${clubId ?? 'null'}, 'central', ${meta.flagged ? "'religion'" : 'null'}, 'blog', '${id}',
          ${meta.closed ? "now(), 'admin'" : 'null, null'});`);
    await post(1, 'club-campus');
    await post(2, 'club-federation', mine);                  // 구독하지 않았지만 관심 동아리
    await post(3, 'club-federation', await club('연합 스터디')); // 내 목록에 없다
    await post(4, 'club-flagged', mine, { flagged: true });
    await post(5, 'club-campus', mine, { closed: true });
    await post(6, 'club-campus', null, { flagged: true });
    const want = ['club-campus/1', 'club-federation/2'];
    const queue = () => ids(db, 'select notice_id id from public.list_byok_pending_school($1, 6)', [u1]);
    const waiting = () => ids(db, 'select n.id from public.platform_notices n where public.notice_ai_waiting($1, n.id)', [u1]);
    const pairs = () => ids(db, 'select w.notice_id id from public.notice_ai_waiting_pairs(array_fill($1::uuid, array[6]), (select array_agg(id) from public.platform_notices)) w', [u1]);
    assert.deepEqual(await queue(), want);
    assert.deepEqual(await waiting(), want);
    assert.deepEqual(await pairs(), want);
    assert.deepEqual(await ids(db, 'select notice_id id from public.list_byok_pending_school($1, 6)', [u2]), []);
    await db.exec(`set request.jwt.claim.sub = '${u1}'`);
    assert.deepEqual(await ids(db, 'select public.my_ai_waiting_notices() id'), want);
    assert.equal((await db.query('select public.my_byok_backfill_count() n')).rows[0].n, 2);
    for (const id of want) await db.query("insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model,deadline_checked) values ($1,$2,'relevant','지원할 수 있어요','m',true)", [u1, id]);
    assert.deepEqual([await queue(), await waiting(), await pairs()], [[], [], []]);
  } finally { await db.close(); }
});
