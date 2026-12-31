import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 모집 글은 관리자가 확인한 뒤에 공개한다: 승인 전 내용은 어디에도 나가지 않고, 올린 본인과 관리자만 본다.
const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [admin, writer, other, operator] = [1, 2, 3, 4].map(id);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const asRole = async (db, role, fn) => { await db.exec(`set role ${role}`); try { return await fn(); } finally { await db.exec('reset role'); } };

async function build() {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create role supabase_auth_admin;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text,
      metadata jsonb, version text default gen_random_uuid()::text, unique (bucket_id, name));
    alter table storage.objects enable row level security;
    grant usage on schema storage, auth to anon, authenticated, service_role;
    grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;
    insert into auth.users(id) values ('${admin}'),('${writer}'),('${other}'),('${operator}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.query('insert into public.admin_users(user_id) values ($1)', [admin]);
  return db;
}
const soon = (days = 10) => new Date(Date.now() + days * 86400e3).toISOString();
const post = (over = {}) => ({ name: '로봇동아리', category: 'central', deadline: soon(), always: false, apply: null, insta: null, summary: '신입 부원을 모집해요', body: '함께해요', title: null, photos: false, ...over });
const ARGS = (p) => [p.name, p.category, p.deadline, p.always, p.apply, p.insta, p.summary, p.body, p.title, p.photos];
const submit = (db, user, over) => as(db, user, async () => (await rows(db,
  'select public.club_submit_recruitment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) id', ARGS(post(over))))[0].id);
const edit = (db, user, ref, over) => as(db, user, async () => (await rows(db,
  'select public.club_edit_post($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) id', [ref, ...ARGS(post(over))]))[0].id);
const mine = (db, user) => as(db, user, () => rows(db, 'select * from public.club_my_posts()'));
const queue = (db) => as(db, admin, () => rows(db, 'select * from public.admin_list_club_pending()'));
const approve = (db, ref, version, user = admin) => as(db, user, async () => (await rows(db, 'select public.admin_approve_club_post($1,$2) id', [ref, version]))[0].id);
const reject = (db, ref, version, reason = 'ad') => as(db, admin, () => db.query('select public.admin_reject_club_post($1,$2,$3)', [ref, version, reason]));
const publish = async (db, user, over) => {
  const ref = await submit(db, user, over);
  return approve(db, ref, (await queue(db)).find((row) => row.ref === ref).version);
};
const notice = async (db, nid) => (await rows(db, 'select * from public.platform_notices where id = $1', [nid]))[0];
const attach = async (db, user, target, meta = { size: 5000, mimetype: 'image/jpeg' }) => {
  const path = await as(db, user, async () => (await rows(db, 'select public.club_media_reserve($1) p', [target]))[0].p);
  await as(db, user, () => db.query("insert into storage.objects(bucket_id,name,owner,owner_id,metadata) values ('club-media',$1,$2,$3,$4)", [path, user, user, meta]));
  await as(db, user, () => db.query('select public.club_media_confirm($1,$2)', [target, path]));
  return path;
};
const readable = (db, user, path) => as(db, user, async () => ({
  object: (await rows(db, "select 1 from storage.objects where bucket_id='club-media' and name=$1", [path])).length,
  row: (await rows(db, 'select 1 from public.platform_notice_media where storage_path=$1', [path])).length,
}));

test('새 글은 승인 전까지 공개 표·AI·알림·공유·RSS 어디에도 없고 승인하면 그때부터 보인다', async () => {
  const db = await build();
  try {
    const ref = await submit(db, writer, {});
    assert.match(ref, /^review\/\d+$/);
    for (const sql of ['select 1 from public.platform_notices', 'select 1 from public.notice_club_meta', 'select 1 from public.club_submissions', 'select 1 from public.get_public_notice_feed()']) assert.deepEqual(await rows(db, sql), [], sql);
    assert.deepEqual((await mine(db, writer)).map((row) => [row.ref, row.state]), [[ref, 'review']]);
    assert.deepEqual(await mine(db, other), []);
    const [row] = await queue(db);
    assert.equal(row.ref, ref);
    assert.equal(row.prev, null);
    assert.equal(row.next.title, '로봇동아리 부원 모집');
    const nid = await approve(db, ref, row.version);
    assert.equal(nid, `club-campus/${ref.split('/')[1]}`);
    assert.equal((await notice(db, nid)).body, '신입 부원을 모집해요\n\n함께해요');
    assert.deepEqual((await mine(db, writer)).map((r) => [r.ref, r.state]), [[nid, 'open']]);
    assert.deepEqual(await queue(db), []);
    assert.deepEqual(await rows(db, 'select user_id, outcome, notice_id from public.club_owner_alerts'), [{ user_id: writer, outcome: 'approved', notice_id: nid }]);
  } finally { await db.close(); }
});

test('표를 직접 읽거나 남의 글을 고치거나 스스로 승인하는 길이 없다', async () => {
  const db = await build();
  try {
    const ref = await submit(db, writer, {});
    for (const role of ['anon', 'authenticated']) for (const sql of ['select 1 from public.club_pending', 'select 1 from public.club_owner_alerts',
      `update public.club_pending set status = 'pending'`, `insert into public.club_pending(id, submitted_by, club_name, category) values ('review/9', '${writer}', 'x', 'central')`]) {
      await assert.rejects(asRole(db, role, () => db.query(sql)), /permission denied/, `${role} ${sql}`);
    }
    for (const sql of [`select public.club_publish('${ref}')`, 'select public.claim_club_owner_alerts()', 'select public.claim_club_admin_alerts()',
      `select public.club_pending_save(null, null, '${writer}', true, null, 'x', 'central', '{}'::jsonb, null)`, `select public.club_media_attach('a','b',1)`]) {
      await assert.rejects(as(db, writer, () => db.query(sql)), /permission denied/, sql);
    }
    await assert.rejects(approve(db, ref, 1, writer), /admin|permission|not_admin|42501/i);
    await assert.rejects(as(db, writer, () => db.query('select * from public.admin_list_club_pending()')), /admin|permission|42501/i);
    await assert.rejects(edit(db, other, ref, {}), /club_not_available/);
    await assert.rejects(as(db, other, () => db.query('select public.club_withdraw($1)', [ref])), /club_not_available/);
    await assert.rejects(as(db, other, () => db.query('select public.club_media_reserve($1)', [ref])), /club_not_available/);
    for (const fn of ['club_submit_recruitment(text,text,timestamptz,boolean,text,text,text,text,text,boolean)', 'club_my_posts()', 'admin_approve_club_post(text,integer)']) {
      assert.equal((await rows(db, `select has_function_privilege('anon', 'public.${fn}', 'execute') v`))[0].v, false, fn);
    }
  } finally { await db.close(); }
});

test('수정은 승인 전까지 앞 내용이 보이고, 다시 고치면 대기본 하나가 바뀌고, 낡은 버전 승인은 거절된다', async () => {
  const db = await build();
  try {
    const nid = await publish(db, writer, {});
    const deadline = (await notice(db, nid)).deadline.toISOString();
    const same = { deadline, title: null };
    assert.equal(await edit(db, writer, nid, same), nid, '같은 내용은 대기본을 만들지 않는다');
    const ref = await edit(db, writer, nid, { ...same, body: '바뀐 글', title: '바뀐 제목' });
    assert.match(ref, /^review\//);
    assert.equal((await notice(db, nid)).body, '신입 부원을 모집해요\n\n함께해요');
    assert.deepEqual((await mine(db, writer)).map((r) => [r.ref, r.state, r.story]), [[nid, 'edit_review', '바뀐 글']]);
    const [first] = await queue(db);
    assert.equal(first.prev.body, '신입 부원을 모집해요\n\n함께해요');
    assert.equal(first.next.body, '신입 부원을 모집해요\n\n바뀐 글');
    assert.equal(await edit(db, writer, nid, { ...same, body: '한 번 더', title: '바뀐 제목' }), ref);
    assert.equal((await queue(db)).length, 1);
    await assert.rejects(approve(db, ref, first.version), /club_changed/);
    await reject(db, ref, first.version + 1, 'info');
    assert.deepEqual((await mine(db, writer)).map((r) => [r.state, r.reason]), [['rejected', 'info']]);
    assert.equal((await notice(db, nid)).body, '신입 부원을 모집해요\n\n함께해요', '돌려보내도 공개 중인 내용은 그대로다');
    const again = await edit(db, writer, nid, { ...same, body: '고쳐서 다시' });
    assert.equal(again, ref);
    await approve(db, again, (await queue(db))[0].version);
    const after = await notice(db, nid);
    assert.equal(after.body, '신입 부원을 모집해요\n\n고쳐서 다시');
    assert.equal(after.title, '로봇동아리 부원 모집', '제목을 직접 적지 않으면 덮지 않는다');
    // 고쳤다가 공개 중인 내용으로 되돌리면 대기본이 없어진다.
    await edit(db, writer, nid, { ...same, body: '잠깐 바꿈' });
    assert.equal(await edit(db, writer, nid, { ...same, body: '고쳐서 다시' }), nid);
    assert.deepEqual(await queue(db), []);
  } finally { await db.close(); }
});

test('마감·내리기는 승인 없이 바로, 대기 중인 새 글은 내리면 사라진다', async () => {
  const db = await build();
  try {
    const nid = await publish(db, writer, {});
    const ref = await edit(db, writer, nid, { body: '대기 중 수정' });
    await as(db, writer, () => db.query('select public.club_close_recruitment($1)', [nid]));
    assert.equal((await rows(db, 'select closed_via from public.notice_club_meta where notice_id=$1', [nid]))[0].closed_via, 'author');
    assert.equal((await mine(db, writer))[0].state, 'closed');
    await assert.rejects(edit(db, writer, nid, {}), /club_not_available/);
    await as(db, writer, () => db.query('select public.club_withdraw($1)', [nid]));
    assert.deepEqual(await mine(db, writer), []);
    assert.deepEqual(await queue(db), []);
    await assert.rejects(approve(db, ref, 1), /club_changed/);
    const waiting = await submit(db, writer, { name: '사진동아리' });
    await assert.rejects(as(db, other, () => db.query('select public.club_close_recruitment($1)', [nid])), /club_not_available/);
    await as(db, writer, () => db.query('select public.club_withdraw($1)', [waiting]));
    assert.deepEqual(await queue(db), []);
  } finally { await db.close(); }
});

test('운영진 공식 공고는 바로 공개, 표시 검사에 걸리면 승인 대기', async () => {
  const db = await build();
  try {
    const [club] = await rows(db, "insert into public.clubs(name, kind, source_url) values ('공식동아리', 'central', 'https://www.skku.edu/x') returning id");
    await db.query('insert into public.club_operators(club_id, user_id) values ($1,$2)', [club.id, operator]);
    const official = (body, title = null, deadline = soon()) => as(db, operator, async () => (await rows(db,
      'select public.club_post_official($1,$2,false,null,null,$3,$4,$5) id', [club.id, deadline, '모집해요', body, title]))[0].id);
    const deadline = soon();
    const nid = await official('처음', null, deadline);
    assert.match(nid, /^club-campus\//);
    assert.equal(await official('고친 글', '새 제목', deadline), nid);
    assert.equal((await notice(db, nid)).body, '모집해요\n\n고친 글');
    assert.deepEqual(await queue(db), []);
    const ref = await official('성경 공부도 해요', null, deadline);
    assert.match(ref, /^review\//);
    assert.equal((await notice(db, nid)).body, '모집해요\n\n고친 글');
    const [row] = await queue(db);
    assert.deepEqual([row.flagged, row.official, row.notice_id], [true, true, nid]);
    assert.equal(await edit(db, operator, nid, { deadline, summary: '모집해요', body: '다시 고친 글', title: '새 제목' }), nid);
    assert.deepEqual(await queue(db), [], '운영진의 걸리지 않는 수정은 바로 반영하고 대기본을 지운다');
    assert.equal((await notice(db, nid)).body, '모집해요\n\n다시 고친 글');
    assert.deepEqual((await rows(db, "select distinct kind from public.club_admin_alerts")).map((r) => r.kind), ['official']);
  } finally { await db.close(); }
});

test('사진은 승인 전에는 본인과 관리자만, 승인하면 글에 붙는다. 사진이 늘면 버전이 바뀐다', async () => {
  const db = await build();
  try {
    const ref = await submit(db, writer, { body: null });
    const before = (await queue(db))[0].version;
    const path = await attach(db, writer, ref);
    assert.deepEqual(await readable(db, writer, path), { object: 1, row: 0 });
    assert.deepEqual(await readable(db, admin, path), { object: 1, row: 0 });
    assert.deepEqual(await readable(db, other, path), { object: 0, row: 0 });
    assert.equal((await as(db, admin, () => rows(db, 'select * from public.admin_club_media($1)', [ref]))).length, 1);
    await assert.rejects(approve(db, ref, before), /club_changed/);
    const nid = await approve(db, ref, (await queue(db))[0].version);
    assert.deepEqual(await readable(db, other, path), { object: 1, row: 1 });
    assert.deepEqual((await notice(db, nid)).images, [`https://club-media.invalid/${path}`]);
    // 공개 글에는 학생이 바로 사진을 붙일 수 없고, 수정본에 붙인다.
    await assert.rejects(as(db, writer, () => db.query('select public.club_media_reserve($1)', [nid])), /club_not_available/);
    const edited = await edit(db, writer, nid, { body: null, deadline: (await notice(db, nid)).deadline.toISOString(), photos: true });
    assert.match(edited, /^review\//);
    const second = await attach(db, writer, edited);
    assert.deepEqual(await readable(db, other, second), { object: 0, row: 0 });
    await approve(db, edited, (await queue(db))[0].version);
    assert.deepEqual(await readable(db, other, second), { object: 1, row: 1 });
    assert.equal((await notice(db, nid)).images.length, 2);
  } finally { await db.close(); }
});

test('관리자 알림은 새 글·수정을 알리고 짧은 시간의 반복 수정은 한 번, 올린 사람 알림은 설정을 따른다', async () => {
  const db = await build();
  try {
    for (const user of [admin, writer]) await db.query(`insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret) values ($1,$2,repeat('p',87),repeat('a',22))`, [user, `https://fcm.googleapis.com/fcm/send/${user}`]);
    const claim = (fn) => asRole(db, 'service_role', async () => (await rows(db, `select public.${fn}() v`))[0].v);
    const ref = await submit(db, writer, { name: '성경읽기' });
    let admins = await claim('claim_club_admin_alerts');
    assert.deepEqual(admins.pushes.map((p) => p.posts.map((x) => [x.name, x.kind, x.flagged])), [[['동아리', 'pending', true]]]);
    await asRole(db, 'service_role', () => db.query("select public.mark_club_admin_push($1,'sent')", [admins.pushes[0].claim_token]));
    await edit(db, writer, ref, { name: '독서모임', body: '바로 다시 고침' });
    assert.deepEqual((await claim('claim_club_admin_alerts')).pushes, []);
    await db.exec("update public.club_admin_alerts set created_at = now() - interval '11 minutes'");
    await edit(db, writer, ref, { name: '독서모임', body: '한참 뒤에 고침' });
    admins = await claim('claim_club_admin_alerts');
    assert.equal(admins.pushes.length, 1);
    await reject(db, ref, (await queue(db))[0].version);
    let owners = await claim('claim_club_owner_alerts');
    assert.deepEqual(owners.map((p) => [p.user_id, p.outcome, p.title]), [[writer, 'rejected', '독서모임 모집 글']]);
    await asRole(db, 'service_role', () => db.query("select public.mark_club_owner_push($1,'sent')", [owners[0].claim_token]));
    assert.deepEqual(await claim('claim_club_owner_alerts'), []);
    await db.query(`insert into public.user_preferences(user_id, notify_question_replies, notify_team_activity) values ($1,false,false)
      on conflict (user_id) do update set notify_question_replies = false, notify_team_activity = false`, [writer]);
    await publish(db, writer, { name: '사진동아리' });
    assert.deepEqual(await claim('claim_club_owner_alerts'), []);
  } finally { await db.close(); }
});

// ── 반대 리뷰 지적(2026-12-24) ──
const clubRow = async (db) => (await rows(db, "insert into public.clubs(name, kind, campus, source_url) values ('성대로봇회','central','인사','https://www.skku.edu/x') returning id"))[0].id;
const operate = (db, club) => db.query('insert into public.club_operators(club_id,user_id) values ($1,$2)', [club, operator]);
const official = (db, user, club, over = {}) => as(db, user, async () => (await rows(db,
  'select public.club_post_official($1,$2,$3,$4,$5,$6,$7,$8) id', [club, over.deadline, false, over.apply ?? null, null, '모집해요', over.body ?? '본문', null]))[0].id);
const row = async (db, ref) => (await queue(db)).find((r) => r.ref === ref);
const meta = async (db, nid) => (await rows(db, 'select official, origin from public.notice_club_meta where notice_id=$1', [nid]))[0];

test('리뷰 1·6: 운영진이 풀린 뒤 승인하면 일반 회원 글, 검사에 걸린 공식 공고를 다시 올려도 대기 글은 하나', async () => {
  const db = await build(), club = await clubRow(db), deadline = soon(20);
  await operate(db, club);
  const first = await official(db, operator, club, { deadline, body: '교회에서 모여요' });
  const again = await official(db, operator, club, { deadline, body: '교회에서 다시 모여요' });
  assert.equal(again, first);
  assert.equal((await queue(db)).length, 1);
  const open = await official(db, operator, club, { deadline: soon(30), body: '동아리방에서 모여요' });
  const edited = await edit(db, operator, open, { deadline: soon(30), body: '교회에서 모여요' });
  await db.query('delete from public.club_operators');
  const nid = await approve(db, first, (await row(db, first)).version);
  assert.deepEqual(await meta(db, nid), { official: false, origin: 'submitted' });
  // 공개 중인 공식 글의 수정본은 올릴 수 없고 돌려보내기만 된다.
  const before = (await notice(db, open)).body;
  await assert.rejects(approve(db, edited, (await row(db, edited)).version), /club_not_operator/);
  assert.equal((await meta(db, open)).official, true);
  assert.equal((await notice(db, open)).body, before);
  await reject(db, edited, (await row(db, edited)).version);
  await db.close();
});

test('리뷰 2: 돌려보낸 수정본은 버릴 수 있고 공개 중인 글은 남는다', async () => {
  const db = await build();
  const nid = await publish(db, writer);
  const ref = await edit(db, writer, nid, { body: '광고' });
  await reject(db, ref, (await row(db, ref)).version);
  await assert.rejects(as(db, other, () => db.query('select public.club_cancel_edit($1)', [nid])), /club_not_available/);
  await as(db, writer, () => db.query('select public.club_cancel_edit($1)', [nid]));
  assert.equal((await mine(db, writer))[0].state, 'open');
  assert.equal((await notice(db, nid)).source_id, 'club-campus');
  await db.close();
});

test('리뷰 3·5: 대기 목록에 새 사진 수, 올리는 중이면 승인 거절(오래된 예약은 무시), 내리면 주인 없는 이름은 정리 대상', async () => {
  const db = await build();
  const ref = await submit(db, writer, { photos: true });
  const reserve = () => as(db, writer, async () => (await rows(db, 'select public.club_media_reserve($1) p', [ref]))[0].p);
  const path = await reserve();
  await assert.rejects(approve(db, ref, (await row(db, ref)).version), /club_uploading/);
  await db.query("update public.club_media set created_at = now() - interval '11 minutes' where storage_path=$1", [path]);
  await attach(db, writer, ref);
  const waiting = await row(db, ref);
  assert.equal(waiting.photos, 1);
  assert.equal(waiting.hidden, false);
  await as(db, writer, () => db.query('select public.club_withdraw($1)', [ref]));
  const left = await rows(db, 'select public.club_media_stale(m) stale from public.club_media m');
  assert.deepEqual(left.map((r) => r.stale), [true, true]);
  await db.close();
});

test('리뷰 3·학생 사진 규칙: 대기 글에서 개수 5장·크기 1MB·형식·바꿔치기를 막는다', async () => {
  const db = await build();
  const ref = await submit(db, writer, { photos: true });
  await assert.rejects(attach(db, writer, ref, { size: 1048577, mimetype: 'image/jpeg' }), /club_invalid_input/);
  await assert.rejects(attach(db, writer, ref, { size: 100, mimetype: 'image/png' }), /club_invalid_input/);
  await db.query('delete from public.club_media'); await db.query("delete from storage.objects");
  await assert.rejects(attach(db, other, ref), /club_not_available/);
  const paths = [];
  for (let i = 0; i < 5; i++) paths.push(await attach(db, writer, ref));
  await assert.rejects(attach(db, writer, ref), /club_media_post_full/);
  await db.query('update storage.objects set version = gen_random_uuid()::text where name=$1', [paths[0]]);
  const listed = await as(db, admin, () => rows(db, 'select * from public.admin_club_media($1)', [ref]));
  assert.equal(listed.filter((r) => r.changed).length, 1);
  await db.close();
});

test('리뷰 4: 소개·모집 글 기록이 없는 옛 글을 고쳐도 본문이 남는다', async () => {
  const db = await build();
  const nid = await publish(db, writer);
  const before = (await notice(db, nid)).body;
  await db.query('update public.club_submissions set summary=null, story=null where notice_id=$1', [nid]);
  assert.equal((await mine(db, writer))[0].story, before);
  const ref = await edit(db, writer, nid, { deadline: soon(30), summary: null, body: null });
  await approve(db, ref, (await row(db, ref)).version);
  assert.equal((await notice(db, nid)).body, before);
  await db.close();
});

test('리뷰 7: 관리자 본인 글도 확인 알림, 숨긴 글의 수정본은 표시, 링크도 표시 검사', async () => {
  const db = await build();
  await db.query("insert into public.user_push_subscriptions(user_id, endpoint, p256dh, auth_secret) values ($1,'https://fcm.googleapis.com/fcm/send/a', repeat('k', 87), repeat('s', 22))", [admin]);
  await submit(db, admin);
  const claim = (await asRole(db, 'service_role', () => rows(db, 'select public.claim_club_admin_alerts() c')))[0].c;
  assert.equal(claim.pushes.length, 1);
  const nid = await publish(db, writer, { name: '숨길동아리' });
  const ref = await edit(db, writer, nid, { body: '새 내용' });
  await db.query("select public.club_hide($1,'admin')", [nid]);
  assert.equal((await row(db, ref)).hidden, true);
  const linked = await submit(db, other, { name: '링크동아리', apply: 'https://forms.gle/church123' });
  const plain = await submit(db, other, { name: '보통동아리', apply: 'https://forms.gle/abc123' });
  assert.equal((await row(db, linked)).flagged, (await rows(db, "select public.club_flag_reason('https://forms.gle/church123') r"))[0].r !== null);
  assert.equal((await row(db, plain)).flagged, false);
  await db.close();
});

test('가장자리 1: 운영진 A의 공개 글은 해제된 운영진 B의 수정본으로 바뀌지 않는다', async () => {
  const db = await build(), club = await clubRow(db), deadline = soon(20);
  await operate(db, club);
  await db.query('insert into public.club_operators(club_id,user_id) values ($1,$2)', [club, other]);
  const open = await official(db, operator, club, { deadline, body: 'A의 글' });
  const ref = await official(db, other, club, { deadline, body: '교회에서 모여요' });
  assert.match(ref, /^review\//);
  await db.query('delete from public.club_operators where user_id=$1', [other]);
  await assert.rejects(approve(db, ref, (await row(db, ref)).version), /club_not_operator/);
  assert.equal((await meta(db, open)).official, true);
  assert.equal((await notice(db, open)).body, '모집해요\n\nA의 글');
  await db.close();
});

test('가장자리 3: 돌려보낸 공식 글의 사진은 다시 올린 글에 붙지 않고 정리 대상이 된다', async () => {
  for (const published of [false, true]) {
    const db = await build(), club = await clubRow(db), deadline = soon(20);
    await operate(db, club);
    const open = published ? await official(db, operator, club, { deadline, body: '처음' }) : null;
    const ref = await official(db, operator, club, { deadline, body: '교회 행사' });
    const path = await attach(db, operator, ref);
    await reject(db, ref, (await row(db, ref)).version, 'religion_politics');
    const nid = await official(db, operator, club, { deadline, body: '평범한 모집' });
    if (published) assert.equal(nid, open);
    assert.match(nid, /^club-campus\//);
    assert.ok(!(await notice(db, nid)).images?.length);
    assert.deepEqual(await readable(db, other, path), { object: 0, row: 0 });
    assert.deepEqual(await rows(db, 'select notice_id, pending_id, public.club_media_stale(m) stale from public.club_media m'),
      [{ notice_id: null, pending_id: null, stale: true }]);
    await db.close();
  }
});

test('가장자리 4: 마감하면 대기 수정본이 없어지고, 다른 길로 닫힌 글의 수정본은 올라가지 않는다', async () => {
  const db = await build();
  const nid = await publish(db, writer);
  const ref = await edit(db, writer, nid, { body: '대기 중 수정' });
  const version = (await row(db, ref)).version;
  await db.query('delete from public.club_owner_alerts');
  await as(db, writer, () => db.query('select public.club_close_recruitment($1)', [nid]));
  assert.deepEqual(await queue(db), []);
  assert.deepEqual(await rows(db, 'select 1 from public.club_admin_alerts where notice_id=$1', [ref]), []);
  await assert.rejects(approve(db, ref, version), /club_changed/);
  const next = await publish(db, writer, { name: '사진동아리' });
  const waiting = await edit(db, writer, next, { name: '사진동아리', body: '대기' });
  await db.query('delete from public.club_owner_alerts');
  await db.query("update public.notice_club_meta set closed_at=now(), closed_via='admin' where notice_id=$1", [next]);
  await assert.rejects(approve(db, waiting, (await row(db, waiting)).version), /club_closed/);
  assert.deepEqual(await rows(db, 'select 1 from public.club_owner_alerts'), []);
  await db.close();
});

test('가장자리 4: 소개·모집 글 기록이 없는 옛 글을 바꾸지 않고 저장하면 수정 대기가 생기지 않는다', async () => {
  const db = await build();
  const nid = await publish(db, writer);
  await db.query('update public.club_submissions set summary=null, story=null where notice_id=$1', [nid]);
  const [post] = await mine(db, writer);
  const deadline = post.deadline.toISOString();
  for (const body of [post.story, null]) assert.equal(await edit(db, writer, nid, { deadline, summary: null, body }), nid);
  assert.deepEqual(await queue(db), []);
  assert.match(await edit(db, writer, nid, { deadline, summary: null, body: '바뀐 글' }), /^review\//);
  await db.close();
});
