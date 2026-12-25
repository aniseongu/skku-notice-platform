import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 관리자 "새 댓글": 관리자만, 작성자 식별 정보 없이, 지운 것은 빼고 숨긴 것은 남긴다.
const dir = new URL('../../supabase/migrations/', import.meta.url);
const [writer, boss, reader, other] = [1, 2, 3, 4].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const post = 'club-campus/1';

async function setup(t) {
  const db = new PGlite();
  await installStorageFixture(db);
  t.after(() => db.close());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    insert into auth.users values ('${writer}','writer@example.test'),('${boss}','boss@example.test'),('${reader}','reader@example.test'),('${other}','other@example.test');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`
    insert into admin_users(user_id) values ('${boss}');
    insert into platform_sources(id,name,url) values ('club-campus','교내 동아리','https://example.test/c') on conflict do nothing;
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen) values
      ('${post}','club-campus','1','로봇 부원 모집','https://example.test/1','2026-12-01',now());
    insert into club_submissions(notice_id,submitted_by,name_key) values ('${post}','${writer}','로봇');`);
  return db;
}
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const as = async (db, user = '', role = 'authenticated') => {
  await db.exec(`reset role; set role ${role}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
};
const write = async (db, user, body, parent = null) => {
  await db.exec('reset role');
  await db.query("update qe_actions set at = at - interval '61 seconds' where user_id = $1", [user]);
  await as(db, user);
  return (await rows(db, "select qe_create_question($1,$2,$3, coalesce(qe_list_comments($1)->>'viewer_role','anon')) as id", [post, body, parent]))[0].id;
};
const listed = async (db, limit = 20, offset = 0) => { await as(db, boss); return rows(db, 'select * from admin_list_comments($1,$2)', [limit, offset]); };

test('only the administrator can list; members and signed-out visitors are refused', async (t) => {
  const db = await setup(t);
  await write(db, reader, '언제 모여요?');
  await as(db, reader);
  await assert.rejects(rows(db, 'select * from admin_list_comments()'), /admin_only/);
  await as(db, '', 'anon');
  await assert.rejects(rows(db, 'select * from admin_list_comments()'), /permission denied/);
  await as(db);
  await assert.rejects(rows(db, 'select * from admin_list_comments()'), /admin_only/);
  await db.exec('reset role');
  const [fn] = await rows(db, "select prosecdef, proconfig from pg_proc where proname = 'admin_list_comments'");
  assert.equal(fn.prosecdef, true);
  assert.match(String(fn.proconfig), /search_path=/);
});

test('newest first with title and anonymous labels, no identity columns, paged by 20', async (t) => {
  const db = await setup(t);
  const q = await write(db, reader, '언제 모여요?');
  await write(db, writer, '수요일이에요', q);
  await write(db, other, '저도 궁금해요');
  const seen = await listed(db);
  assert.deepEqual(Object.keys(seen[0]), ['post_id', 'kind', 'body', 'notice_title', 'role', 'anon_no', 'reports', 'created_at', 'hidden_at', 'total']);
  assert.deepEqual(seen.map((r) => [r.body, r.kind, r.role, r.anon_no, r.notice_title, Number(r.total)]), [
    ['저도 궁금해요', 'question', null, 2, '로봇 부원 모집', 3], ['수요일이에요', 'answer', 'writer', null, '로봇 부원 모집', 3], ['언제 모여요?', 'question', null, 1, '로봇 부원 모집', 3]]);
  const wire = JSON.stringify(seen);
  for (const secret of [writer, boss, reader, other, 'example.test']) assert.equal(wire.includes(secret), false, secret);
  await db.exec('reset role');
  await db.query(`insert into qe_posts(kind,user_id,question_notice_id,body,created_at)
    select 'question', $1, $2, '예전 ' || n, now() - n * interval '1 hour' from generate_series(1, 25) n`, [reader, post]);
  assert.equal((await listed(db, 100)).length, 20);
  const second = await listed(db, 20, 20);
  assert.equal(second.length, 8);
  assert.equal(Number(second[0].total), 28);
});

test('hiding through the existing admin function shows in the list and can be undone; deleted comments are left out', async (t) => {
  const db = await setup(t);
  const q = await write(db, reader, '언제 모여요?');
  const a = await write(db, other, '저도요', q);
  await as(db, boss);
  await db.query("select admin_set_hidden('answer', $1, true)", [a]);
  assert.deepEqual((await listed(db)).map((r) => [r.kind, r.hidden_at !== null]), [['answer', true], ['question', false]]);
  await as(db, reader);
  const [{ value }] = await rows(db, 'select qe_list_comments($1) as value', [post]);
  assert.deepEqual(value.comments.map((c) => c.body), ['언제 모여요?']);
  await as(db, boss);
  await db.query("select admin_set_hidden('answer', $1, false)", [a]);
  assert.equal((await listed(db))[0].hidden_at, null);
  await as(db, other);
  await db.query('select qe_delete($1)', [a]);
  assert.deepEqual((await listed(db)).map((r) => r.body), ['언제 모여요?']);
});
