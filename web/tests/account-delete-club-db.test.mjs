import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 계정 삭제(Edge Function이 auth.users 행을 지운다)가 공고만 올리는 계정에서도 되는지, 올린 글과 사진이 어떻게 남는지.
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

test('공개한 글·사진과 확인 중인 글이 있는 계정도 지워진다: 확인 중인 글은 사라지고, 공개한 글은 남되 사진은 더 보이지 않는다', async () => {
  const db = await build();
  try {
    const ref = await submit(db, writer, { photos: true });
    const path = await attach(db, writer, ref);
    const nid = await approve(db, ref, (await queue(db))[0].version);
    assert.deepEqual(await readable(db, other, path), { object: 1, row: 1 });
    const pending = await submit(db, writer, { name: '연극동아리' });
    assert.match(pending, /^review\//);
    await db.query('delete from auth.users where id = $1', [writer]);
    assert.equal((await notice(db, nid))?.id, nid, '공개한 글은 남는다');
    assert.deepEqual(await rows(db, 'select 1 from public.club_pending'), []);
    assert.deepEqual(await rows(db, 'select 1 from public.club_submissions where notice_id = $1', [nid]), []);
    assert.deepEqual(await readable(db, other, path), { object: 0, row: 0 }, '올린 사람이 없는 사진은 읽을 수 없다');
    assert.deepEqual(await rows(db, 'select owner, owner_id from storage.objects where name = $1', [path]), [{ owner: null, owner_id: null }]);
  } finally { await db.close(); }
});
