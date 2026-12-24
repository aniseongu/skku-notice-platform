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

test('official posts: 20 reports never change visibility; admin alert appears; dismiss re-arms at 3 fresh reports', async () => {
  const { db, post } = await build();
  try {
    const nid = await post(10);
    for (const r of reporters.slice(0, 2)) await report(db, r, nid);
    assert.equal((await alertOf(db)).pending, 0);
    for (const r of reporters.slice(2, 20)) await report(db, r, nid);
    assert.equal(await source(db, nid), 'club-campus');
    assert.deepEqual(await rows(db, 'select closed_at is null c from public.notice_club_meta where notice_id=$1', [nid]), [{ c: true }]);
    const alert = await alertOf(db);
    assert.equal(alert.pending, 1);
    assert.deepEqual([alert.items[0].notice_id, alert.items[0].reports], [nid, 20]);
    // 정리 작업도 숨기지 않는다
    await db.exec('set role service_role'); await db.query('select public.club_sweep_open_posts()'); await db.exec('reset role');
    assert.equal(await source(db, nid), 'club-campus');
    await db.exec("update public.club_report_review set flagged_at = now() - interval '100 hours'");
    await db.exec('set role service_role');
    assert.deepEqual((await db.query('select public.club_sweep_open_posts() r')).rows[0].r, { closed: 0, asked: 0 });
    await db.exec('reset role');
    assert.equal(await source(db, nid), 'club-campus');
    // dismiss: 경고가 사라지고 이후 신고만 다시 센다
    await resolve(db, nid, 'dismiss');
    assert.equal((await alertOf(db)).pending, 0);
    await db.exec("update public.club_reports set created_at = now() - interval '1 hour'");
    for (const r of reporters.slice(20, 22)) await report(db, r, nid).catch(() => null);
    for (const r of reporters.slice(0, 2)) await db.exec(`delete from public.club_reports where notice_id='${nid}' and reporter_id='${r}'`);
    await report(db, reporters[0], nid); await report(db, reporters[1], nid);
    assert.equal((await alertOf(db)).pending, 1);
    assert.equal(await source(db, nid), 'club-campus');
    assert.ok((await admin_(db, () => rows(db, 'select action, actor from public.admin_list_club_audit(50)'))).some((a) => a.action === 'report_dismiss' && a.actor === admin));
  } finally { await db.close(); }
});

test('actions: dismiss/close/hide only, admin only; student posts still hide at 3', async () => {
  const { db, club, post } = await build();
  try {
    const nid = await post(10);
    await as(db, other, async () => {
      await assert.rejects(db.query("select public.admin_resolve_club_report($1,'close')", [nid]), /admin_only/);
      await assert.rejects(db.query("select public.admin_restore_club_post($1,'club-campus')", [nid]), /admin_only/);
      await assert.rejects(db.query('select * from public.admin_ops_status()'), /admin_only/);
    });
    for (const bad of ['keep', 'restore', 'delete', '']) await admin_(db, async () => assert.rejects(db.query('select public.admin_resolve_club_report($1,$2)', [nid, bad]), /club_invalid_input/));
    await resolve(db, nid, 'close');
    assert.deepEqual(await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [nid]), [{ closed_via: 'admin' }]);
    assert.equal(await source(db, nid), 'club-campus');
    const second = await post(12);
    const listed = async (n) => (await admin_(db, () => rows(db, 'select notice_id, hidden from public.admin_list_reported_club_posts()'))).find((r) => r.notice_id === n)?.hidden;
    await report(db, reporters[0], second);
    assert.equal(await listed(second), false);
    await resolve(db, second, 'hide');
    assert.equal(await source(db, second), 'club-flagged');
    // 처리한 뒤에는 새 신고가 없으면 목록에서 빠진다. 신고 뒤에 게시판이 숨김으로 바뀐 글은 hidden으로 보인다.
    assert.equal(await listed(second), undefined);
    const third = await post(14);
    await report(db, reporters[0], third);
    await db.query("update public.platform_notices set source_id = 'club-flagged' where id = $1", [third]);
    assert.equal(await listed(third), true);
    await as(db, other, () => assert.rejects(db.query('select * from public.admin_list_reported_club_posts()'), /admin_only/));
    assert.deepEqual(await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [second]), [{ closed_via: 'admin' }]);
    // 학생 제보는 3명이면 숨김
    const sub = await as(db, other, async () => (await db.query("select public.club_submit_recruitment('학생 동아리',null,$1,false,$2,null,null) id", [days(20), FORM])).rows[0].id);
    for (const r of reporters.slice(0, 3)) await report(db, r, sub);
    assert.equal(await source(db, sub), 'club-flagged');
    assert.equal(club > 0, true);
  } finally { await db.close(); }
});

test('restore is admin-only, explicit board, re-checks flags, never reopens, and nothing else un-hides', async () => {
  const { db, club, post } = await build();
  try {
    const nid = await post(10);
    await as(db, op, () => db.query('select public.club_close_recruitment($1)', [nid]));
    await resolve(db, nid, 'hide');
    // 운영진 경로는 숨긴 글을 되살리지 못한다
    await as(db, op, async () => {
      await assert.rejects(db.query('select public.club_close_recruitment($1)', [nid]), /club_not_available/);
      await assert.rejects(db.query('select public.club_confirm_open($1)', [nid]), /club_not_available/);
      await db.query('select public.club_update_profile($1,$2,$3::jsonb)', [club, '코딩 모임', '[]']);
    });
    const again = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, days(10), FORM])).rows[0].id);
    assert.notEqual(again, nid); // 같은 마감의 숨긴 글을 고치지 않고 새로 만든다
    assert.equal(await source(db, nid), 'club-flagged');
    await db.exec('set role service_role'); await db.query('select public.club_sweep_open_posts()'); await db.exec('reset role');
    assert.equal(await source(db, nid), 'club-flagged');
    // 복원: 게시판을 직접 고른다
    await admin_(db, async () => {
      await assert.rejects(db.query("select public.admin_restore_club_post($1,'school')", [nid]), /club_invalid_input/);
      await assert.rejects(db.query("select public.admin_restore_club_post($1,null)", [nid]), /club_invalid_input/);
      await assert.rejects(db.query("select public.admin_restore_club_post($1,'club-campus')", [again]), /club_not_available/); // 숨기지 않은 글
    });
    // 표시 검사에 걸리면 그대로 숨김
    await as(db, op, () => db.query("select public.club_update_profile($1,'선교 모임이에요','[]')", [club]));
    assert.equal((await admin_(db, async () => (await db.query("select public.admin_restore_club_post($1,'club-campus') ok", [nid])).rows[0].ok)), false);
    assert.equal(await source(db, nid), 'club-flagged');
    await db.exec('update public.clubs set flagged = null, op_summary = null'); await db.exec('update public.notice_club_meta set flagged = null');
    assert.equal((await admin_(db, async () => (await db.query("select public.admin_restore_club_post($1,'club-federation') ok", [nid])).rows[0].ok)), true);
    assert.equal(await source(db, nid), 'club-federation');
    assert.deepEqual(await rows(db, 'select closed_via, closed_at is not null c from public.notice_club_meta where notice_id=$1', [nid]), [{ closed_via: 'operator', c: true }]); // 닫힌 채
    const actions = (await admin_(db, () => rows(db, 'select action, actor from public.admin_list_club_audit(100)')));
    for (const a of ['restore_blocked_flag', 'restore']) assert.ok(actions.some((x) => x.action === a && x.actor === admin), a);
    // 신고자 정보는 일반 사용자·운영진이 읽을 수 없다
    for (const u of [op, other]) await as(db, u, async () => {
      await assert.rejects(db.query('select * from public.club_reports'), /permission denied/);
      await assert.rejects(db.query('select * from public.club_report_review'), /permission denied/);
    });
  } finally { await db.close(); }
});
