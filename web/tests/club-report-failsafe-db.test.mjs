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
    assert.deepEqual(await rows(db, 'select source_id, closed_at is null c from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id where n.id=$1', [nid]), [{ source_id: 'club-flagged', c: true }]); // 숨김은 닫기와 따로다
    await as(db, admin, async () => assert.rejects(db.query("select public.admin_resolve_club_report($1,'restore')", [nid]), /club_invalid_input/));
    await as(db, admin, () => db.query("select public.admin_resolve_club_report($1,'keep')", [nid]));
    assert.equal(await visible(db, nid), true);
    assert.deepEqual(await rows(db, 'select source_id from public.platform_notices where id=$1', [nid]), [{ source_id: 'club-campus' }]);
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

test('keep restores only report-hidden posts, to the exact prior board, re-checking flags and keeping closed state', async () => {
  const { db, nid } = await build();
  try {
    const club = (await rows(db, 'select id from public.clubs'))[0].id;
    const hide8 = async (n) => { for (const r of reporters.slice(0, 8)) await report(db, r, n); };
    const keep = (n) => as(db, admin, () => db.query("select public.admin_resolve_club_report($1,'keep')", [n]));
    const source = async (n) => (await rows(db, 'select source_id from public.platform_notices where id=$1', [n]))[0].source_id;
    const actions = async () => (await as(db, admin, () => rows(db, 'select action, actor from public.admin_list_club_audit(100)')));

    // 기록: 숨김은 신고자가 행위자, 복원은 관리자
    await hide8(nid);
    assert.equal(await source(nid), 'club-flagged');
    assert.ok((await actions()).some((a) => a.action === 'auto_hide_reports' && a.actor === reporters[7]));
    assert.ok((await actions()).some((a) => a.action === 'review_flagged'));
    // 운영진은 숨겨진 글을 닫거나 확인할 수 없다
    await as(db, op, async () => assert.rejects(db.query('select public.club_close_recruitment($1)', [nid]), /club_not_available/));
    // 숨긴 뒤 동아리 소개가 종교 표시에 걸리면 keep해도 숨김 유지
    await as(db, op, () => db.query("select public.club_update_profile($1,'선교 모임이에요','[]')", [club]));
    await keep(nid);
    assert.equal(await source(nid), 'club-flagged');
    assert.ok((await actions()).some((a) => a.action === 'report_keep_stayed_hidden' && a.actor === admin));
    await db.exec("update public.clubs set flagged = null, op_summary = null");
    await db.exec("update public.notice_club_meta set flagged = null");

    // 연합 동아리는 연합 게시판으로, 닫힌 글은 닫힌 채로 복원
    await db.exec("insert into public.clubs(name,kind,source_url) values ('연합 모임','federation','https://x')");
    const fed = (await rows(db, "select id from public.clubs where name='연합 모임'"))[0].id;
    await db.exec(`insert into public.club_operators(club_id,user_id) values (${fed}, '${op}')`);
    const fn = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [fed, new Date(Date.now() + 9 * 86400e3).toISOString(), FORM])).rows[0].id);
    await as(db, op, () => db.query('select public.club_close_recruitment($1)', [fn]));
    await hide8(fn);
    assert.equal(await source(fn), 'club-flagged');
    assert.equal((await sweep(db)).hidden, 0); // 이미 숨긴 글은 정리가 다시 건드리지 않는다
    await keep(fn);
    assert.equal(await source(fn), 'club-federation');
    assert.deepEqual(await rows(db, 'select closed_via, closed_at is not null c from public.notice_club_meta where notice_id=$1', [fn]), [{ closed_via: 'operator', c: true }]);

    // 작성자 철회·관리자 숨김 뒤에는 keep이 되살리지 못한다
    const second = await as(db, op, async () => (await db.query('select public.club_post_official($1,$2,false,$3,null,null) id', [club, new Date(Date.now() + 12 * 86400e3).toISOString(), FORM])).rows[0].id);
    for (const r of reporters.slice(0, 8)) await report(db, r, second);
    assert.equal(await source(second), 'club-flagged');
    await as(db, op, () => db.query('select public.club_withdraw($1)', [second]));
    await keep(second);
    assert.equal(await source(second), 'club-flagged');
    assert.deepEqual(await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [second]), [{ closed_via: 'author' }]);
  } finally { await db.close(); }
});
