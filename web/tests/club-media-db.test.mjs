import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';

// 동아리 모집 글의 본문과 사진: 발급한 이름으로만 올리고, 보이는 글의 사진만 다른 사람이 읽는다.
const migration = '20261224100000_club_submit_media.sql';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [u1, u2, u3, u4, u5] = [1, 2, 3, 4, 5].map(id);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const asService = async (db, fn) => { await db.exec('set role service_role'); try { return await fn(); } finally { await db.exec('reset role'); } };

async function build() {
  const db = new PGlite();
  // Supabase의 storage 표와 기본 권한(행 접근은 RLS가 정한다).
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
    insert into auth.users(id) values ('${u1}'),('${u2}'),('${u3}'),('${u4}'),('${u5}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await autoApprove(db, { studentPhotos: true });
  return db;
}

const soon = () => new Date(Date.now() + 10 * 86400e3).toISOString();
let seq = 0;
const submit = (db, user, over = {}) => as(db, user, async () => {
  const a = { name: `시험모임${++seq}`, summary: '신입 부원을 모집해요', body: null, ...over };
  return (await db.query('select public.club_submit_recruitment($1,$2,$3,false,null,null,$4,$5) id', [a.name, 'central', a.deadline ?? soon(), a.summary, a.body])).rows[0].id;
});
const reserve = (db, user, notice, mime = 'image/jpeg') => as(db, user, async () => (await db.query('select public.club_media_reserve($1,$2) p', [notice, mime])).rows[0].p);
const upload = (db, user, path, meta = { size: 5000, mimetype: 'image/jpeg' }, bucket = 'club-media') => as(db, user, () =>
  db.query('insert into storage.objects(bucket_id,name,owner,owner_id,metadata) values ($1,$2,$3,$4,$5)', [bucket, path, user, user, meta]));
const confirm = (db, user, notice, path) => as(db, user, () => db.query('select public.club_media_confirm($1,$2)', [notice, path]));
const attach = async (db, user, notice) => { const p = await reserve(db, user, notice); await upload(db, user, p); await confirm(db, user, notice, p); return p; };
const readable = (db, user, path) => as(db, user, async () => ({
  object: (await rows(db, "select 1 from storage.objects where bucket_id='club-media' and name=$1", [path])).length,
  row: (await rows(db, 'select 1 from public.platform_notice_media where storage_path=$1', [path])).length,
}));
const NONE = { object: 0, row: 0 };
const ALL = { object: 1, row: 1 };

test('club submit: body is cleaned, keeps line breaks, is screened, and the old 7-argument call still works', async () => {
  const db = await build();
  try {
    const nid = await submit(db, u1, { body: '  첫 줄 <모집>\r\n\r\n\r\n\r\n문의 010-1234-5678 https://evil.example a@b.co\n둘째 줄  ' });
    const [n] = await rows(db, 'select body, source_id from public.platform_notices where id=$1', [nid]);
    assert.equal(n.body, '신입 부원을 모집해요\n\n첫 줄 〈모집〉\n\n문의\n둘째 줄');
    assert.equal(n.source_id, 'club-campus');
    await assert.rejects(submit(db, u1, { body: 'x'.repeat(3001) }), /club_invalid_input/);
    const flagged = await submit(db, u1, { body: '매주 성경 공부를 해요' });
    assert.equal((await rows(db, 'select source_id from public.platform_notices where id=$1', [flagged]))[0].source_id, 'club-flagged');
    const old = await as(db, u2, async () => (await db.query("select public.club_submit_recruitment('옛날 번들','central',$1,false,null,null,null) id", [soon()])).rows[0].id);
    assert.match(old, /^club-campus\//);
    const named = await as(db, u2, async () => (await db.query("select public.club_submit_recruitment(p_club_name => '이름 인자', p_category => 'central', p_deadline => null, p_always_open => true, p_apply_url => null, p_instagram_url => null, p_summary => null) id")).rows[0].id);
    assert.match(named, /^club-campus\//);
    assert.equal((await rows(db, "select count(*)::int n from pg_proc where proname='club_submit_recruitment'"))[0].n, 1);
    // 같은 사람이 같은 모집을 다시 올리면 글은 늘지 않고 모집 글만 바뀐다.
    const deadline = soon();
    const first = await submit(db, u3, { name: '되풀이', deadline, body: null });
    assert.equal(await submit(db, u3, { name: '되풀이', deadline, body: '새로 적은 글' }), first);
    assert.equal((await rows(db, 'select body from public.platform_notices where id=$1', [first]))[0].body, '신입 부원을 모집해요\n\n새로 적은 글');
    await db.exec((await readFile(new URL(migration, dir), 'utf8'))); // 다시 실행해도 된다
  } finally { await db.close(); }
});

test('club media: ownership, issued names, limits and object checks', async (t) => {
  const db = await build();
  try {
    const mine = await submit(db, u1);
    const theirs = await submit(db, u2);
    await t.test('anon has nothing', async () => {
      await db.exec('set role anon');
      for (const sql of ["select public.club_media_reserve('x')", "select public.club_media_confirm('x','y')", "select public.club_media_visible('x')", 'select * from public.club_media', 'select * from public.platform_notice_media', 'select public.club_media_garbage(1)'])
        await assert.rejects(db.query(sql), /permission denied/);
      assert.equal((await rows(db, 'select 1 from storage.objects')).length, 0);
      await assert.rejects(db.query("insert into storage.objects(bucket_id,name) values ('club-media','a')"), /row-level security|permission denied/);
      await db.exec('reset role');
    });
    await t.test('authenticated cannot read the reservation table or call worker functions', async () => {
      for (const sql of ['select * from public.club_media', 'select public.club_media_garbage(1)', "select public.club_media_purged('{}')"])
        await assert.rejects(as(db, u1, () => db.query(sql)), /permission denied/);
    });
    await t.test('cannot attach to someone else’s post or a non-submitted post', async () => {
      await assert.rejects(reserve(db, u1, theirs), /club_not_available/);
      await assert.rejects(reserve(db, u1, 'club-campus/999999'), /club_not_available/);
      await assert.rejects(reserve(db, u1, mine, 'image/png'), /club_invalid_input/);
    });
    await t.test('only the issued name, only by its owner, never overwritten', async () => {
      await assert.rejects(upload(db, u1, `p-${'a'.repeat(32)}.jpg`), /row-level security/);
      const path = await reserve(db, u1, mine);
      assert.match(path, /^p-[a-f0-9]{32}\.jpg$/);
      assert.ok(!path.includes(u1.replaceAll('-', '')));
      await assert.rejects(upload(db, u2, path), /row-level security/);
      await assert.rejects(confirm(db, u1, mine, path), /club_media_missing/);
      await assert.rejects(upload(db, u1, path, {}, 'login-board-media'), /row-level security/);
      await upload(db, u1, path);
      await assert.rejects(upload(db, u1, path), /duplicate key|unique/);
      assert.equal((await as(db, u1, () => rows(db, "update storage.objects set name='x' returning id"))).length, 0);
      assert.equal((await as(db, u1, () => rows(db, 'delete from storage.objects returning id'))).length, 0);
      // 확정 전에는 본인만 객체를 읽는다.
      assert.deepEqual(await readable(db, u1, path), { object: 1, row: 0 });
      assert.deepEqual(await readable(db, u2, path), NONE);
      await assert.rejects(confirm(db, u2, mine, path), /club_not_available/);
      await assert.rejects(confirm(db, u2, theirs, path), /club_not_available/);
      await confirm(db, u1, mine, path);
      await confirm(db, u1, mine, path); // 두 번 확정해도 한 장
      const [n] = await rows(db, 'select images, body from public.platform_notices where id=$1', [mine]);
      assert.deepEqual(n.images, [`https://club-media.invalid/${path}`]);
      assert.deepEqual(await readable(db, u2, path), ALL);
      assert.deepEqual((await rows(db, 'select owner, owner_id from storage.objects where name=$1', [path]))[0], { owner: null, owner_id: null });
      assert.deepEqual(Object.keys((await as(db, u2, () => rows(db, 'select * from public.platform_notice_media')))[0]).filter((k) => /user|upload|owner/.test(k)), []);
    });
    await t.test('object size and type are checked at confirm', async () => {
      for (const meta of [{ size: 2000000, mimetype: 'image/jpeg' }, { size: 10, mimetype: 'image/png' }, { mimetype: 'image/jpeg' }]) {
        const p = await reserve(db, u2, theirs); await upload(db, u2, p, meta);
        await assert.rejects(confirm(db, u2, theirs, p), /club_invalid_input/);
      }
    });
    await t.test('a sixth photo is refused', async () => {
      for (let i = 0; i < 4; i++) await attach(db, u1, mine);
      await assert.rejects(reserve(db, u1, mine), /club_media_post_full/);
      assert.equal((await rows(db, 'select jsonb_array_length(images) n from public.platform_notices where id=$1', [mine]))[0].n, 5);
    });
    await t.test('daily limit per user', async () => {
      const posts = [];
      for (let i = 0; i < 5; i++) posts.push(await submit(db, u3));
      for (let i = 0; i < 20; i++) {
        await reserve(db, u3, posts[Math.floor(i / 5)]);
        await db.exec(`update public.club_media set confirmed_at = now(), size_bytes = 1 where uploaded_by = '${u3}'`); // 확정 전 5개 상한 시험이 아니다
      }
      await assert.rejects(reserve(db, u3, posts[4]), /club_rate_limited/);
    });
    await t.test('total storage cap counts stored objects, even uploaded but never confirmed ones', async () => {
      const post = await submit(db, u4);
      const names = "'p-' || lpad(to_hex(g), 32, '0') || '.jpg'";
      // 올리지 않은 채 1시간이 지난 이름은 자리를 차지하지 않는다.
      await db.exec(`insert into public.club_media(storage_path, notice_id, uploaded_by, created_at)
        select ${names}, '${theirs}', '${u2}', now() - interval '61 minutes' from generate_series(1, 200) g`);
      await reserve(db, u4, post);
      // 같은 이름에 객체가 있으면 확정하지 않았어도 센다.
      await db.exec(`insert into storage.objects(bucket_id, name, metadata)
        select 'club-media', ${names}, '{"size":1048576,"mimetype":"image/jpeg"}'::jsonb from generate_series(1, 200) g`);
      await assert.rejects(reserve(db, u4, post), /club_media_full/);
      await db.exec("delete from storage.objects where bucket_id = 'club-media' and (metadata->>'size') = '1048576'");
      await reserve(db, u4, post);
    });
  } finally { await db.close(); }
});

test('club media: hidden, withdrawn, expired, deleted posts and accounts', async () => {
  const db = await build();
  try {
    const withdrawn = await submit(db, u1);
    const reported = await submit(db, u1);
    const pending = await submit(db, u1);
    const [a, b] = [await attach(db, u1, withdrawn), await attach(db, u1, reported)];
    assert.deepEqual(await readable(db, u5, a), ALL);
    await as(db, u1, () => db.query('select public.club_withdraw($1)', [withdrawn]));
    for (const u of [u2, u3, u4]) await as(db, u, () => db.query('select public.club_report($1)', [reported]));
    for (const p of [a, b]) {
      assert.deepEqual(await readable(db, u5, p), NONE);
      assert.deepEqual(await readable(db, u1, p), ALL);
    }
    await assert.rejects(reserve(db, u1, withdrawn), /club_not_available/);
    // 숨김 게시판에 처음부터 올라간 글, 게시판만 바꿔 숨긴 글에는 붙일 수 없다.
    const flagged = await submit(db, u1, { body: '교회에서 모여요' });
    await assert.rejects(reserve(db, u1, flagged), /club_not_available/);
    const moved = await submit(db, u1);
    const f = await attach(db, u1, moved);
    const half = await reserve(db, u1, moved);
    await upload(db, u1, half);
    await db.exec(`update public.platform_notices set source_id='club-flagged' where id='${moved}'`);
    await assert.rejects(reserve(db, u1, moved), /club_not_available/);
    await assert.rejects(confirm(db, u1, moved, half), /club_not_available/);
    assert.deepEqual(await readable(db, u5, f), NONE);
    assert.deepEqual(await readable(db, u1, f), ALL);
    await db.exec(`insert into public.admin_users(user_id) values ('${u4}')`);
    assert.deepEqual(await readable(db, u4, f), ALL); // 검토하는 관리자
    assert.deepEqual(await readable(db, u4, half), NONE);
    // 내린 뒤에는 올려 둔 객체도 확정되지 않는다.
    const gone = await submit(db, u2);
    const waiting = await reserve(db, u2, gone);
    await upload(db, u2, waiting);
    await as(db, u2, () => db.query('select public.club_withdraw($1)', [gone]));
    await assert.rejects(confirm(db, u2, gone, waiting), /club_not_available/);
    assert.deepEqual(await readable(db, u5, waiting), NONE);
    // 올린 지 1시간 지난 글, 마감한 글, 신고를 받은 글에는 못 붙인다.
    for (const change of [
      (n) => `update public.club_submissions set created_at = now() - interval '61 minutes' where notice_id='${n}'`,
      (n) => `update public.notice_club_meta set closed_at = now(), closed_via = 'admin' where notice_id='${n}'`,
      (n) => `update public.notice_club_meta set ends_at = now() - interval '1 minute' where notice_id='${n}'`,
      (n) => `insert into public.club_reports(notice_id, reporter_id) values ('${n}', '${u3}')`,
    ]) {
      const n = await submit(db, u2);
      await db.exec(change(n));
      await assert.rejects(reserve(db, u2, n), /club_not_available/);
    }
    await db.exec("delete from public.club_actions where action = 'submit'"); // 하루 올리기 상한 시험이 아니다
    // 발급 1시간이 지나면 올라간 객체도 확정되지 않는다.
    const recent = await submit(db, u2);
    const late1 = await reserve(db, u2, recent);
    await upload(db, u2, late1);
    await db.exec(`update public.club_media set created_at = now() - interval '61 minutes' where storage_path='${late1}'`);
    await assert.rejects(confirm(db, u2, recent, late1), /club_media_expired/);
    await db.exec(`update public.club_media set created_at = now() - interval '59 minutes' where storage_path='${late1}'`);
    await confirm(db, u2, recent, late1);
    await db.exec(`delete from public.club_media where storage_path in ('${half}', '${waiting}')`);

    const stale = await reserve(db, u1, pending);
    await upload(db, u1, stale);
    await db.exec(`update public.club_media set created_at = now() - interval '90 minutes' where storage_path = '${stale}'`);
    const late = `p-${'b'.repeat(32)}.jpg`;
    await db.exec(`insert into public.club_media(storage_path, notice_id, uploaded_by, created_at) values ('${late}', '${pending}', '${u1}', now() - interval '90 minutes')`);
    await assert.rejects(upload(db, u1, late), /row-level security/); // 발급 1시간 뒤에는 못 올린다
    const garbage = () => asService(db, async () => (await rows(db, 'select public.club_media_garbage(200) p')).map((r) => r.p));
    assert.deepEqual(await garbage(), []);
    await db.exec(`update public.club_media set created_at = now() - interval '5 hours' where storage_path in ('${stale}', '${late}')`);
    assert.deepEqual((await garbage()).sort(), [stale, late].sort());
    await db.exec(`delete from public.platform_notices where id = '${withdrawn}'`);
    assert.ok((await garbage()).includes(a));
    assert.deepEqual(await readable(db, u1, a), NONE);
    const purged = await asService(db, async () => (await rows(db, 'select public.club_media_purged($1) n', [[stale, late, a, f]]))[0].n);
    assert.equal(purged, 3); // 아직 쓰는 사진(f)은 남는다
    assert.equal((await rows(db, 'select count(*)::int n from public.platform_notice_media where storage_path=$1', [a]))[0].n, 0);
    assert.equal((await rows(db, 'select count(*)::int n from public.club_media where storage_path=$1', [f]))[0].n, 1);

    // 계정 삭제: 확정 전 객체의 소유자를 풀고, 사진은 바로 안 보이며 정리 대상이 된다.
    const post = await submit(db, u2);
    const kept = await attach(db, u2, post);
    const open = await reserve(db, u2, post);
    await upload(db, u2, open);
    await db.exec(`delete from auth.users where id = '${u2}'`);
    assert.equal((await rows(db, 'select count(*)::int n from storage.objects where owner_id=$1', [u2]))[0].n, 0);
    assert.deepEqual(await readable(db, u5, kept), NONE);
    assert.ok((await garbage()).includes(kept));
    await asService(db, () => db.query('select public.club_media_purged($1)', [[kept, open]]));
    assert.deepEqual((await rows(db, 'select images from public.platform_notices where id=$1', [post]))[0].images, []);
  } finally { await db.close(); }
});

test('official posts: same body and photo rules, only the posting operator while still an operator', async () => {
  const db = await build();
  try {
    await db.exec(`insert into public.clubs(name,kind,source_url) values ('가 동아리','central','https://x'),('나 동아리','central','https://x');
      insert into public.club_operators(club_id,user_id) select id, '${u1}' from public.clubs where name='가 동아리';
      insert into public.club_operators(club_id,user_id) select id, '${u2}' from public.clubs where name='나 동아리';
      insert into public.club_operators(club_id,user_id) select id, '${u3}' from public.clubs where name='가 동아리';`);
    const club = (await rows(db, "select id from public.clubs where name='가 동아리'"))[0].id;
    const deadline = soon();
    const post = (user, body, summary = '한 줄') => as(db, user, async () => (await db.query('select public.club_post_official($1,$2,false,null,null,$3,$4) id', [club, deadline, summary, body])).rows[0].id);
    const body = async (n) => (await rows(db, 'select body from public.platform_notices where id=$1', [n]))[0].body;
    const last = (user) => as(db, user, async () => (await rows(db, 'select summary, body from public.club_last_post($1)', [club]))[0]);
    await assert.rejects(post(u2, '남의 동아리'), /club_operator_only/);
    const nid = await post(u1, '우리를 <소개>해요 010-1234-5678');
    assert.equal(await body(nid), '한 줄\n\n우리를 〈소개〉해요');
    assert.deepEqual(await last(u1), { summary: '한 줄', body: '우리를 〈소개〉해요' });
    // 옛 6인자 호출은 그대로 되고, 앞서 적은 모집 글을 지우지 않는다.
    const again = await as(db, u1, async () => (await db.query('select public.club_post_official($1,$2,false,null,null,$3) id', [club, deadline, '바뀐 줄'])).rows[0].id);
    assert.equal(again, nid);
    assert.equal(await body(nid), '바뀐 줄\n\n우리를 〈소개〉해요');
    assert.equal((await rows(db, "select count(*)::int n from pg_proc where proname='club_post_official'"))[0].n, 1);
    const photo = await attach(db, u1, nid);
    assert.deepEqual(await readable(db, u5, photo), ALL);
    await assert.rejects(reserve(db, u2, nid), /club_not_available/); // 다른 동아리 운영진
    await attach(db, u3, nid); // 같은 동아리의 다른 운영진도 마감 전까지 붙일 수 있다
    await db.exec(`update public.club_submissions set created_at = now() - interval '3 days' where notice_id='${nid}'`);
    await attach(db, u1, nid); // 공식 글은 1시간 제한이 없다
    await assert.rejects(reserve(db, u5, nid), /club_not_available/);
    const pending = await reserve(db, u1, nid);
    await db.exec(`delete from public.club_operators where user_id='${u1}'`);
    await assert.rejects(upload(db, u1, pending), /row-level security/);
    await assert.rejects(confirm(db, u1, nid, pending), /club_not_available/);
    await assert.rejects(reserve(db, u1, nid), /club_not_available/);
    assert.deepEqual(await readable(db, u5, photo), ALL); // 이미 붙인 사진은 글과 함께 남는다
    // 관리자 숨김과 같은 경로
    await db.query("select public.club_hide($1, 'admin')", [nid]);
    assert.deepEqual(await readable(db, u5, photo), NONE);
  } finally { await db.close(); }
});

const official = async (db) => {
  await db.exec(`insert into public.clubs(name,kind,source_url) values ('다 동아리','central','https://x');
    insert into public.club_operators(club_id,user_id) select id, '${u1}' from public.clubs where name='다 동아리';`);
  const club = (await rows(db, "select id from public.clubs where name='다 동아리'"))[0].id;
  const deadline = soon();
  return (summary, body = null) => as(db, u1, async () => (await db.query('select public.club_post_official($1,$2,false,null,null,$3,$4) id', [club, deadline, summary, body])).rows[0].id);
};
const overwrite = (db, path) => db.query('update storage.objects set version = gen_random_uuid()::text where name=$1', [path]);
const adminMedia = (db, user, notice) => as(db, user, () => rows(db, 'select * from public.admin_club_media($1)', [notice]));

test('review 1: a swapped object is hidden from others and marked for the admin; no version, no confirm', async () => {
  const db = await build();
  try {
    await db.exec(`insert into public.admin_users(user_id) values ('${u4}')`);
    const nid = await submit(db, u1);
    const path = await attach(db, u1, nid);
    assert.deepEqual(await readable(db, u5, path), ALL);
    assert.deepEqual(await adminMedia(db, u4, nid), [{ storage_path: path, changed: false }]);
    await overwrite(db, path);
    assert.deepEqual(await readable(db, u5, path), NONE);
    assert.deepEqual(await adminMedia(db, u4, nid), [{ storage_path: path, changed: true }]);
    assert.equal((await readable(db, u4, path)).object, 1);
    await assert.rejects(adminMedia(db, u5, nid), /admin/);
    const next = await reserve(db, u1, nid);
    await upload(db, u1, next);
    await db.query('update storage.objects set version = null where name=$1', [next]);
    await assert.rejects(confirm(db, u1, nid, next), /club_invalid_input/);
  } finally { await db.close(); }
});

test('review 2: confirming an already confirmed name stays successful after the window closes', async () => {
  const db = await build();
  try {
    const nid = await submit(db, u1);
    const path = await attach(db, u1, nid);
    await db.exec(`update public.club_submissions set created_at = now() - interval '2 hours' where notice_id='${nid}'`);
    await db.exec(`insert into public.club_reports(notice_id, reporter_id) values ('${nid}', '${u3}')`);
    await confirm(db, u1, nid, path);
    await assert.rejects(confirm(db, u2, nid, path), /club_not_available/);
  } finally { await db.close(); }
});

test('review 5: stale reservations free the total cap; one user holds at most five pending names; cleanup takes 500', async () => {
  const db = await build();
  try {
    const mine = await submit(db, u1);
    const theirs = await submit(db, u2);
    await db.exec(`insert into public.club_media(storage_path, notice_id, uploaded_by, created_at)
      select 'p-' || lpad(to_hex(g), 32, '0') || '.jpg', '${theirs}', '${u2}', now() - interval '61 minutes' from generate_series(1, 600) g`);
    await reserve(db, u1, mine);
    for (let i = 0; i < 4; i++) await reserve(db, u1, mine);
    const other = await submit(db, u1);
    await assert.rejects(reserve(db, u1, other), /club_media_pending_full/);
    await db.exec(`update public.club_media set created_at = now() - interval '5 hours' where uploaded_by='${u2}'`);
    const garbage = await asService(db, () => rows(db, 'select public.club_media_garbage(1000) p'));
    assert.equal(garbage.length, 500);
  } finally { await db.close(); }
});

test('review 6: photos of a post hidden for seven days become garbage', async () => {
  const db = await build();
  try {
    const nid = await submit(db, u1);
    const path = await attach(db, u1, nid);
    await as(db, u1, () => db.query('select public.club_withdraw($1)', [nid]));
    const garbage = () => asService(db, async () => (await rows(db, 'select public.club_media_garbage(500) p')).map((r) => r.p));
    await db.exec(`update public.club_submissions set hidden_at = now() - interval '6 days' where notice_id='${nid}'`);
    assert.deepEqual(await garbage(), []);
    await db.exec(`update public.club_submissions set hidden_at = now() - interval '8 days' where notice_id='${nid}'`);
    assert.deepEqual(await garbage(), [path]);
    assert.equal(await asService(db, async () => (await rows(db, 'select public.club_media_purged($1) n', [[path]]))[0].n), 1);
    assert.deepEqual((await rows(db, 'select images from public.platform_notices where id=$1', [nid]))[0].images, []);
  } finally { await db.close(); }
});

test('review 8: updating an official post with nothing written keeps a body for the photos', async () => {
  const db = await build();
  try {
    const post = await official(db);
    const nid = await post(null);
    await attach(db, u1, nid);
    assert.equal(await post(null), nid);
    assert.equal((await rows(db, 'select body from public.platform_notices where id=$1', [nid]))[0].body, '사진과 함께 올린 모집 글이에요');
  } finally { await db.close(); }
});

test('club title: the writer title is cleaned and checked, screened, and replaces the title when posted again', async () => {
  const db = await build();
  try {
    const post = (user, title, over = {}) => as(db, user, async () => (await db.query(
      'select public.club_submit_recruitment(p_club_name => $1, p_category => $2, p_deadline => $3, p_always_open => false, p_apply_url => null, p_instagram_url => null, p_summary => null, p_body => $4, p_title => $5) id',
      [over.name ?? `제목모임${++seq}`, 'central', over.deadline ?? soon(), over.body ?? '함께해요', title])).rows[0].id);
    const notice = async (nid) => (await rows(db, 'select title, source_id, body from public.platform_notices where id=$1', [nid]))[0];
    const deadline = soon();
    const nid = await post(u1, '  봄 신입 모집  010-1234-5678 https://x.example ', { name: '제목동아리', deadline });
    assert.equal((await notice(nid)).title, '봄 신입 모집');
    for (const bad of ['a'.repeat(61), '<b>모집', '첫 줄\n둘째 줄', 'https://only.example', '   ']) await assert.rejects(post(u2, bad), /club_invalid_input/);
    // 다시 올리면 글은 늘지 않고 새 제목과 본문이 반영된다.
    assert.equal(await post(u1, '추가 모집', { name: '제목동아리', deadline, body: '바뀐 글' }), nid);
    assert.deepEqual(await notice(nid), { title: '추가 모집', source_id: 'club-campus', body: '바뀐 글' });
    // 제목만으로도 표시 검사에 걸린다(새 글과 다시 올린 글 모두).
    const preacher = await post(u3, '성경 공부 모임원');
    assert.equal((await rows(db, 'select source_id from public.platform_notices where id=$1', [preacher]))[0].source_id, 'club-flagged');
    assert.equal(await post(u1, '교회 봉사 모집', { name: '제목동아리', deadline }), nid);
    assert.equal((await notice(nid)).source_id, 'club-flagged');
    // 제목을 안 보내는 옛 웹은 자동 제목.
    const old = await submit(db, u4, { name: '옛제목' });
    assert.equal((await notice(old)).title, '옛제목 부원 모집');
  } finally { await db.close(); }
});
