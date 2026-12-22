import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [op, admin] = [1, 9].map(id);
const reporters = Array.from({ length: 12 }, (_, i) => id(20 + i));
const FORM = 'https://forms.gle/abc123';
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${op}','o@x.kr'),('${admin}','a@x.kr'),${reporters.map((r, i) => `('${r}','r${i}@x.kr')`).join(',')};`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
    insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x');
    insert into public.club_operators(club_id,user_id) select id, '${op}' from public.clubs;`);
  const club = (await rows(db, 'select id from public.clubs'))[0].id;
  const nid = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, new Date(Date.now() + 10 * 86400e3).toISOString(), FORM])).rows[0].id);
  return { db, nid };
}
const report = (db, u, n) => as(db, u, () => db.query('select public.club_report($1)', [n]));
const visible = (db, n) => as(db, reporters[11], async () => (await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [n]))[0].n === 1);
const sweep = async (db) => { await db.exec('set role service_role'); try { return (await db.query('select public.club_sweep_open_posts() r')).rows[0].r; } finally { await db.exec('reset role'); } };

test('8 reports hide pending review; keep restores; later reports count fresh', async () => {
  const { db, nid } = await build();
  try {
    for (const r of reporters.slice(0, 7)) await report(db, r, nid);
    assert.equal(await visible(db, nid), true);
    await report(db, reporters[7], nid);
    assert.equal(await visible(db, nid), false);
    assert.deepEqual(await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [nid]), [{ closed_via: 'report' }]);
    await as(db, admin, async () => assert.rejects(db.query("select public.admin_resolve_club_report($1,'restore')", [nid]), /club_invalid_input/));
    await as(db, admin, () => db.query("select public.admin_resolve_club_report($1,'keep')", [nid]));
    assert.equal(await visible(db, nid), true);
    assert.deepEqual(await rows(db, 'select closed_at is null c, closed_via from public.notice_club_meta where notice_id=$1', [nid]), [{ c: true, closed_via: null }]);
    assert.equal((await rows(db, 'select count(*)::int n from public.club_reports where notice_id=$1', [nid]))[0].n, 8); // 행은 남는다
    // keep 이전 신고는 세지 않는다: 새 신고 2건으로는 검토 대기가 안 된다
    await db.exec("update public.club_reports set created_at = now() - interval '1 day'");
    for (const r of reporters.slice(8, 10)) await report(db, r, nid);
    assert.equal((await rows(db, 'select needs_review from public.club_report_review where notice_id=$1', [nid]))[0].needs_review, false);
    await report(db, reporters[10], nid);
    assert.equal((await rows(db, 'select needs_review from public.club_report_review where notice_id=$1', [nid]))[0].needs_review, true);
  } finally { await db.close(); }
});

test('3 reports unreviewed for 72 hours are hidden by the sweep; review state is admin-only', async () => {
  const { db, nid } = await build();
  try {
    for (const r of reporters.slice(0, 3)) await report(db, r, nid);
    assert.deepEqual(await sweep(db), { closed: 0, asked: 0, hidden: 0 });
    await db.exec("update public.club_report_review set flagged_at = now() - interval '73 hours'");
    assert.equal((await sweep(db)).hidden, 1);
    assert.equal(await visible(db, nid), false);
    assert.equal((await sweep(db)).hidden, 0);
    // 어떤 로그인 사용자도 검토 상태를 읽지 못한다
    for (const u of [op, reporters[0]]) await as(db, u, async () => {
      await assert.rejects(db.query('select * from public.club_report_review'), /permission denied/);
      await assert.rejects(db.query('select * from public.club_reports'), /permission denied/);
      await assert.rejects(db.query('select needs_review from public.notice_club_meta'), /column "needs_review" does not exist/);
      assert.deepEqual(Object.keys((await rows(db, 'select * from public.club_notice_status limit 1'))[0] ?? { notice_id: 1, status: 1, needs_confirm: 1 }).sort(), ['needs_confirm', 'notice_id', 'status']);
    });
    await db.exec('set role authenticated'); await db.exec(`set request.jwt.claim.sub='${op}'`);
    await assert.rejects(db.query('select public.club_sweep_open_posts()'), /permission denied/);
    await db.exec('reset role; reset request.jwt.claim.sub');
  } finally { await db.close(); }
});
