import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [op, admin, other] = [1, 9, 8].map(id);
const reporters = Array.from({ length: 22 }, (_, i) => id(20 + i));
const FORM = 'https://forms.gle/abc123';
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const days = (n) => new Date(Date.now() + n * 86400e3).toISOString();

async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${op}','o@x.kr'),('${admin}','a@x.kr'),('${other}','x@x.kr'),${reporters.map((r, i) => `('${r}','r${i}@x.kr')`).join(',')};`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await autoApprove(db);
  await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
    insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x'),('연합 모임','federation','https://x');
    insert into public.club_operators(club_id,user_id) select id, '${op}' from public.clubs;`);
  const club = (await rows(db, "select id from public.clubs where name='패거리'"))[0].id;
  const post = (d) => as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, days(d), FORM])).rows[0].id);
  return { db, club, post };
}
const report = (db, u, n) => as(db, u, () => db.query('select public.club_report($1)', [n]));
const source = async (db, n) => (await rows(db, 'select source_id from public.platform_notices where id=$1', [n]))[0].source_id;
const admin_ = (db, fn) => as(db, admin, fn);
const alertOf = async (db) => (await admin_(db, async () => (await db.query('select public.admin_ops_status() s')).rows[0].s)).club_reports;
const resolve = (db, n, a) => admin_(db, () => db.query('select public.admin_resolve_club_report($1,$2)', [n, a]));

const blog = () => ({ origin: 'blog', origin_post_id: '123', article_no: '123', title: '패거리 부원 모집', url: 'https://blog.naver.com/a/1',
  posted_on: days(0).slice(0, 10), deadline: days(10), category: 'central', club_id: null, apply_url: FORM, body: 'b', always_open: false });
const NID = 'club-campus/123';
const upsert = async (db, row) => {
  await db.exec('set role service_role');
  try { await db.query('select public.club_upsert_posts($1::jsonb)', [JSON.stringify([row])]); } finally { await db.exec('reset role'); }
};
const state = async (db) => (await rows(db, `select n.source_id, n.title, m.flagged, m.closed_via from public.platform_notices n
  join public.notice_club_meta m on m.notice_id = n.id where n.id = '${NID}'`))[0];

test('re-crawl never un-hides a hidden blog post or reopens a closed one', async () => {
  const { db } = await build();
  try {
    await upsert(db, blog());
    await resolve(db, NID, 'hide');
    const hidden = await state(db);
    await upsert(db, { ...blog(), title: '패거리 모집 새 제목' });
    await upsert(db, { ...blog(), category: 'federation' });
    assert.deepEqual(await state(db), hidden);
    assert.equal(hidden.source_id, 'club-flagged');
    assert.equal((await rows(db, "select count(*)::int c from public.platform_notices where id like 'club%'"))[0].c, 1);

    await db.exec("update public.platform_notices set source_id='club-campus'; update public.notice_club_meta set closed_via='admin'");
    await upsert(db, { ...blog(), title: '패거리 모집 새 제목' });
    assert.deepEqual(await state(db), { source_id: 'club-campus', title: '패거리 모집 새 제목', flagged: null, closed_via: 'admin' });
    // 마감한(보이는) 글도 다시 읽은 내용이 검사에 걸리면 숨긴다. 걸린 제목으로 고치지 않는다.
    await upsert(db, { ...blog(), title: '선교 모임 모집', flagged: 'religion' });
    assert.deepEqual(await state(db), { source_id: 'club-flagged', title: '패거리 모집 새 제목', flagged: 'religion', closed_via: 'admin' });
  } finally { await db.close(); }
});

test('a visible open post whose re-crawl is flagged gets hidden, not updated', async () => {
  const { db } = await build();
  try {
    await upsert(db, blog());
    await upsert(db, { ...blog(), title: '선교 모임 모집', flagged: 'religion' });
    assert.deepEqual(await state(db), { source_id: 'club-flagged', title: blog().title, flagged: 'religion', closed_via: 'flag' });
  } finally { await db.close(); }
});

test('hidden or closed club posts: no deadline reminder, member cannot read meta', async () => {
  const { db } = await build();
  try {
    await upsert(db, blog());
    await db.query("insert into public.user_notice_states(user_id,notice_id,is_saved) values ($1,$2,true)", [other, NID]);
    const reminders = async () => (await rows(db, 'select notice_id from public.saved_deadline_reminder_notices')).length;
    const meta = () => as(db, other, () => rows(db, 'select apply_url from public.notice_club_meta'));
    assert.equal(await reminders(), 1);
    assert.equal((await meta()).length, 1);
    await db.exec("update public.notice_club_meta set closed_at=now(), closed_via='operator'");
    assert.equal(await reminders(), 0);
    await db.exec("update public.notice_club_meta set closed_at=null, closed_via=null");
    await resolve(db, NID, 'hide');
    await db.exec("update public.notice_club_meta set closed_at=null, closed_via=null");
    assert.equal(await reminders(), 0);
    assert.deepEqual(await meta(), []);
  } finally { await db.close(); }
});
