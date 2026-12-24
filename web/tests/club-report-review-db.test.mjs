import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [op, r1, r2, r3, admin] = [1, 2, 3, 4, 9].map(id);
const FORM = 'https://forms.gle/abc123';
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

test('reports on official and blog posts need admin review instead of auto-hiding', async () => {
  const db = new PGlite();
  await installStorageFixture(db);
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated; create schema extensions;
      insert into auth.users values ('${op}','o@x.kr'),('${r1}','1@x.kr'),('${r2}','2@x.kr'),('${r3}','3@x.kr'),('${admin}','a@x.kr');`);
    for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
    await autoApprove(db);
    await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
      insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x');
      insert into public.club_operators(club_id,user_id) select id, '${op}' from public.clubs;`);
    const club = (await rows(db, 'select id from public.clubs'))[0].id;
    const days = (n) => new Date(Date.now() + n * 86400e3).toISOString();
    const official = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, days(10), FORM])).rows[0].id);
    await db.exec(`select public.club_upsert_posts('[{"origin":"blog","origin_post_id":"9","article_no":"9","title":"패거리 모집","url":"https://blog.naver.com/a/9","club_id":${club},"category":"central","apply_url":"https://blog.naver.com/a/9"}]'::jsonb)`);
    const report = (u, n) => as(db, u, () => db.query('select public.club_report($1)', [n]));

    await assert.rejects(report(op, official), /club_not_available/); // 작성한 운영진은 자기 글을 신고하지 않는다
    for (const u of [r1, r1, r2]) await report(u, official);
    assert.equal((await rows(db, 'select count(*)::int n from public.club_report_review where notice_id=$1', [official]))[0].n, 0);
    await report(r3, official);
    for (const u of [r1, r2, r3]) await report(u, 'club-campus/9');
    for (const n of [official, 'club-campus/9']) {
      assert.deepEqual(await rows(db, 'select needs_review from public.club_report_review where notice_id=$1', [n]), [{ needs_review: true }]);
      await as(db, r1, async () => assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [n]))[0].n, 1)); // 계속 보인다
    }

    // 신고 수·신고자는 관리자만: 운영진·일반 사용자는 표·관리자 RPC를 쓰지 못한다
    for (const u of [op, r1]) await as(db, u, async () => {
      await assert.rejects(db.query('select * from public.club_reports'), /permission denied/);
      await assert.rejects(db.query('select * from public.admin_list_reported_club_posts()'), /admin_only/);
      await assert.rejects(db.query("select public.admin_resolve_club_report($1,'hide')", [official]), /admin_only/);
    });
    const listed = await as(db, admin, () => rows(db, 'select * from public.admin_list_reported_club_posts()'));
    assert.deepEqual(listed.map((r) => [r.notice_id, r.report_count, r.needs_review, r.official, r.origin]).sort(),
      [[official, 3, true, true, 'operator'], ['club-campus/9', 3, true, false, 'blog']].sort());
    assert.ok(listed.every((r) => r.club_name === '패거리' && !('reporter_id' in r)));

    await as(db, admin, async () => assert.rejects(db.query("select public.admin_resolve_club_report($1,'delete')", [official]), /club_invalid_input/));
    await as(db, admin, () => db.query("select public.admin_resolve_club_report($1,'dismiss')", ['club-campus/9']));
    assert.deepEqual(await rows(db, "select needs_review from public.club_report_review where notice_id='club-campus/9'"), [{ needs_review: false }]);
    assert.equal((await rows(db, "select count(*)::int n from public.club_reports where notice_id='club-campus/9'"))[0].n, 3); // 신고 행은 남긴다
    await as(db, admin, () => db.query("select public.admin_resolve_club_report($1,'hide')", [official]));
    assert.equal((await rows(db, 'select source_id from public.platform_notices where id=$1', [official]))[0].source_id, 'club-flagged');
    assert.deepEqual(await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [official]), [{ closed_via: 'admin' }]);
    await as(db, r1, async () => assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [official]))[0].n, 0));
    const log = (await as(db, admin, () => rows(db, 'select action, notice_id from public.admin_list_club_audit(50)'))).map((r) => r.action);
    assert.ok(log.includes('report_dismiss') && log.includes('report_hide'), JSON.stringify(log));
    // 종교·정치 표시로 숨기면 'flag'로 남는다
    await as(db, op, () => db.query("select public.club_update_profile($1,'선교 모임이에요','[]')", [club]));
    assert.deepEqual(await rows(db, "select closed_via from public.notice_club_meta where notice_id='club-campus/9'"), [{ closed_via: 'flag' }]);
  } finally { await db.close(); }
});
