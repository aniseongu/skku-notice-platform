import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const [u1, u2, u3, admin] = [1, 2, 3, 9].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const FORM = 'https://forms.gle/abc123';
async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${u1}','a@x.kr'),('${u2}','b@x.kr'),('${u3}','c@x.kr'),('${admin}','admin@x.kr');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await autoApprove(db);
  await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
    insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x');
    insert into public.club_operators(club_id,user_id) select id, '${u1}' from public.clubs where name='패거리';`);
  return db;
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const asService = async (db, fn) => { await db.exec('set role service_role'); try { return await fn(); } finally { await db.exec('reset role'); } };
const soon = (days = 10) => new Date(Date.now() + days * 86400e3).toISOString();
const status = async (db, id) => as(db, u2, async () => (await rows(db, 'select status, needs_confirm from public.club_notice_status where notice_id=$1', [id]))[0]);

test('status derives from dates; early close by operator only; closed_by is not readable', async () => {
  const db = await build();
  try {
    const club = (await rows(db, "select id from public.clubs"))[0].id;
    const post = (deadline, always = false) => as(db, u1, async () => (await db.query('select public.club_post_official($1,$2,$3,$4,null,null) id', [club, deadline, always, FORM])).rows[0].id);
    const open = await post(soon(20));
    const closing = await post(soon(2));
    assert.deepEqual(await status(db, open), { status: 'open', needs_confirm: false });
    assert.equal((await status(db, closing)).status, 'closing_soon');
    await db.exec("update public.notice_club_meta set starts_on = current_date + 3 where notice_id = '" + open + "'");
    assert.equal((await status(db, open)).status, 'upcoming');
    await db.exec("update public.notice_club_meta set starts_on = current_date, ends_at = now() - interval '1 minute' where notice_id = '" + open + "'");
    assert.equal((await status(db, open)).status, 'closed');
    // 운영진만 닫을 수 있다
    await as(db, u2, async () => assert.rejects(db.query('select public.club_close_recruitment($1)', [closing]), /club_operator_only/));
    await as(db, u1, () => db.query('select public.club_close_recruitment($1)', [closing]));
    assert.equal((await status(db, closing)).status, 'closed');
    assert.deepEqual(await rows(db, "select closed_via from public.notice_club_meta where notice_id=$1", [closing]), [{ closed_via: 'operator' }]);
    // 제보(공식 아님)는 운영진도 이 RPC로 닫지 못한다
    const sub = await as(db, u2, async () => (await db.query("select public.club_submit_recruitment('다른 동아리',null,$1,false,$2,null,null) id", [soon(30), FORM])).rows[0].id);
    await as(db, u1, async () => assert.rejects(db.query('select public.club_close_recruitment($1)', [sub]), /club_not_available/));
    // 관리자 닫기, 작성자·행위자는 meta에 열이 없다
    await as(db, admin, () => db.query('select public.admin_close_club_recruitment($1)', [sub]));
    assert.equal((await rows(db, "select closed_via from public.notice_club_meta where notice_id=$1", [sub]))[0].closed_via, 'admin');
    assert.equal((await rows(db, "select count(*)::int n from information_schema.columns where table_name='notice_club_meta' and column_name like '%closed_by%'"))[0].n, 0);
    await as(db, u2, async () => assert.rejects(db.query('select public.admin_close_club_recruitment($1)', [sub]), /admin_only/));
  } finally { await db.close(); }
});

test('always-open posts: needs_confirm at 30 days, one request per 30 days, confirm resets, auto-close at 60 days', async () => {
  const db = await build();
  try {
    const club = (await rows(db, "select id from public.clubs"))[0].id;
    const id = await as(db, u1, async () => (await db.query('select public.club_post_official($1,null,true,$2,null,null) id', [club, FORM])).rows[0].id);
    const sub = await as(db, u2, async () => (await db.query("select public.club_submit_recruitment('학생 제보 동아리',null,null,true,$1,null,null) id", [FORM])).rows[0].id);
    const age = (nid, days) => db.exec(`update public.platform_notices set first_seen = now() - interval '${days} days' where id = '${nid}'`);
    const sweep = () => asService(db, async () => (await db.query('select public.club_sweep_open_posts() r')).rows[0].r);
    assert.deepEqual(await sweep(), { closed: 0, asked: 0 });
    await age(id, 31);
    assert.equal((await status(db, id)).needs_confirm, true);
    assert.deepEqual(await sweep(), { closed: 0, asked: 1 });
    assert.deepEqual(await sweep(), { closed: 0, asked: 0 }); // 30일에 한 번
    await as(db, u1, async () => assert.deepEqual((await rows(db, 'select notice_id from public.club_pending_confirms()')).map((r) => r.notice_id), [id]));
    await as(db, u2, async () => assert.deepEqual(await rows(db, 'select * from public.club_pending_confirms()'), []));
    await as(db, u2, async () => assert.rejects(db.query('select public.club_confirm_open($1)', [id]), /club_operator_only/));
    await as(db, u1, () => db.query('select public.club_confirm_open($1)', [id]));
    assert.equal((await status(db, id)).needs_confirm, false);
    await as(db, u1, async () => assert.deepEqual(await rows(db, 'select * from public.club_pending_confirms()'), []));
    // 확인 없이 60일: 공식·제보 모두 자동 마감
    await age(sub, 61);
    await db.exec(`update public.notice_club_meta set confirmed_at = now() - interval '61 days' where notice_id = '${id}'`);
    assert.deepEqual(await sweep(), { closed: 2, asked: 0 });
    for (const n of [id, sub]) assert.deepEqual(await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [n]), [{ closed_via: 'deadline' }]);
    assert.equal((await status(db, id)).status, 'closed');
    await db.exec('set role authenticated'); await db.exec(`set request.jwt.claim.sub='${u1}'`);
    await assert.rejects(db.query('select public.club_sweep_open_posts()'), /permission denied/);
    await db.exec('reset role; reset request.jwt.claim.sub');
  } finally { await db.close(); }
});

test('rejection reason visible only to the requester; reports cannot stack; audit log is admin-only', async () => {
  const db = await build();
  try {
    const club = (await rows(db, "select id from public.clubs"))[0].id;
    const rid = await as(db, u3, async () => (await db.query("select public.club_request_operator($1,null,'신청') id", [club])).rows[0].id);
    await as(db, admin, async () => assert.rejects(db.query("select public.admin_decide_operator_request($1,false,null,$2)", [rid, 'x'.repeat(101)]), /club_invalid_input/));
    await as(db, admin, () => db.query("select public.admin_decide_operator_request($1,false,null,$2)", [rid, '학생회 확인이 필요해요']));
    await as(db, u3, async () => assert.deepEqual((await rows(db, 'select status, reject_reason from public.club_my_operator_requests()'))[0], { status: 'rejected', reject_reason: '학생회 확인이 필요해요' }));
    await as(db, u2, async () => assert.deepEqual(await rows(db, 'select * from public.club_my_operator_requests()'), []));

    const nid = await as(db, u2, async () => (await db.query("select public.club_submit_recruitment('신고 동아리',null,$1,false,$2,null,null) id", [soon(), FORM])).rows[0].id);
    for (let i = 0; i < 3; i += 1) await as(db, u3, () => db.query('select public.club_report($1)', [nid]));
    assert.equal((await rows(db, 'select count(*)::int n from public.club_reports where notice_id=$1', [nid]))[0].n, 1);
    await as(db, u1, () => db.query('select public.club_report($1)', [nid]));
    assert.equal((await rows(db, 'select hidden_at is null h from public.club_submissions where notice_id=$1', [nid]))[0].h, true); // 2명 신고는 숨기지 않는다
    await as(db, admin, () => db.query('select public.club_report($1)', [nid]));
    assert.equal((await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [nid]))[0].closed_via, 'report');

    await as(db, u1, () => db.query('select public.club_post_official($1,null,true,null,null,null)', [club]));
    const log = await as(db, admin, () => rows(db, 'select action from public.admin_list_club_audit(50)'));
    assert.ok(['reject_operator', 'post_official'].every((a) => log.some((r) => r.action === a)), JSON.stringify(log));
    await as(db, u1, async () => assert.rejects(db.query('select * from public.admin_list_club_audit(10)'), /admin_only/));
    await as(db, u1, async () => assert.rejects(db.query('select * from public.club_audit_log'), /permission denied/));
  } finally { await db.close(); }
});
