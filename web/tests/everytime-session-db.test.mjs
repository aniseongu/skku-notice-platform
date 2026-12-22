import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migration = '20261222160000_everytime_rotated_at.sql';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const [admin, member] = ['00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b2'];
const CIPHER = 'SUPER-SECRET-CIPHERTEXT-VALUE';

async function build() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
    create table storage.objects(id int primary key, bucket_id text, name text);
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated, service_role;
    insert into auth.users values ('${admin}'), ('${member}');
  `);
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.sql') && n <= migration).sort()) await db.exec(await readFile(new URL(f, dir), 'utf8'));
  await db.exec(`insert into public.admin_users(user_id) values ('${admin}')`);
  return db;
}
const as = async (db, role, sub) => {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub ?? '']);
  await db.exec(`set role ${role}`);
};

test('ops_secrets and ops_action_log are closed to anon and signed-in users, open to service_role', async () => {
  const db = await build();
  try {
    await as(db, 'service_role');
    await db.query("insert into public.ops_secrets(name, ciphertext, updated_by) values ('everytime', $1, $2)", [CIPHER, admin]);
    assert.equal((await db.query('select ciphertext from public.ops_secrets')).rows[0].ciphertext, CIPHER);
    for (const [role, sub] of [['anon', null], ['authenticated', member], ['authenticated', admin]]) {
      await as(db, role, sub);
      for (const sql of ['select * from public.ops_secrets', 'select ciphertext from public.ops_secrets', 'select * from public.ops_action_log']) {
        await assert.rejects(db.query(sql), { code: '42501' }, `${role}: ${sql}`);
      }
      await assert.rejects(db.query("insert into public.ops_secrets(name, ciphertext) values ('x','y')"), { code: '42501' });
      await assert.rejects(db.query("update public.ops_secrets set ciphertext = 'y'"), { code: '42501' });
      await assert.rejects(db.query('delete from public.ops_secrets'), { code: '42501' });
    }
    const rls = (await db.query("select relname, relrowsecurity from pg_class where relname in ('ops_secrets','ops_action_log') order by 1")).rows;
    assert.deepEqual(rls.map((r) => r.relrowsecurity), [true, true]);
    await as(db, 'service_role');
    await assert.rejects(db.query("insert into public.ops_secrets(name, ciphertext) values ('Bad Name','y')"), { code: '23514' });
  } finally { await db.close(); }
});

test('admin_everytime_status: admin only, never returns the ciphertext, reports state and backoff', async () => {
  const db = await build();
  try {
    await as(db, 'anon');
    await assert.rejects(db.query('select * from public.admin_everytime_status()'), { code: '42501' });
    await as(db, 'authenticated', member);
    await assert.rejects(db.query('select * from public.admin_everytime_status()'), { code: '42501' });
    await as(db, 'authenticated', admin);
    let row = (await db.query('select * from public.admin_everytime_status()')).rows[0];
    assert.equal(row.connected, false);
    assert.equal(row.updated_at, null);
    assert.equal(row.backoff_until, null);
    await as(db, 'service_role');
    await db.query("insert into public.ops_secrets(name, ciphertext, updated_by) values ('everytime', $1, $2)", [CIPHER, admin]);
    await db.query("insert into public.club_collection_state(key, last_success_at) values ('everytime-club', now() - interval '2 hours')");
    await db.query("insert into public.club_collection_state(key, last_success_at, detail) values ('everytime-club-failure', now() - interval '1 hour', 'session')");
    await db.query("insert into public.club_collection_state(key, last_success_at) values ('everytime-club-backoff', now() - interval '1 hour')");
    await as(db, 'authenticated', admin);
    row = (await db.query('select * from public.admin_everytime_status()')).rows[0];
    assert.deepEqual(Object.keys(row).sort(), ['backoff_until', 'connected', 'last_failure_at', 'last_failure_kind', 'last_success_at', 'rotated_at', 'updated_at']);
    assert.equal(row.connected, true);
    assert.equal(row.last_failure_kind, 'session');
    assert.ok(row.last_success_at && row.last_failure_at && row.updated_at);
    assert.ok(new Date(row.backoff_until) > new Date()); // 1시간 전 실패 + 6시간
    assert.equal(row.rotated_at, null);
    assert.equal(JSON.stringify(row).includes(CIPHER), false);
    await as(db, 'service_role');
    await db.query("update public.club_collection_state set last_success_at = now() - interval '7 hours' where key = 'everytime-club-backoff'");
    await as(db, 'authenticated', admin);
    assert.equal((await db.query('select * from public.admin_everytime_status()')).rows[0].backoff_until, null);
    await as(db, 'service_role');
    await db.query("delete from public.club_collection_state where key = 'everytime-club-backoff'");
    await as(db, 'authenticated', admin);
    assert.equal((await db.query('select * from public.admin_everytime_status()')).rows[0].backoff_until, null);
  } finally { await db.close(); }
});

test('rotated_at is reported without touching who/when the admin connected', async () => {
  const db = await build();
  try {
    await as(db, 'service_role');
    await db.query("insert into public.ops_secrets(name, ciphertext, updated_at, updated_by) values ('everytime', 'c', '2026-12-01T00:00:00Z', $1)", [admin]);
    await db.query("update public.ops_secrets set ciphertext = 'c2', rotated_at = '2026-12-20T00:00:00Z' where name = 'everytime'");
    await as(db, 'authenticated', admin);
    const row = (await db.query('select * from public.admin_everytime_status()')).rows[0];
    assert.equal(new Date(row.updated_at).toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(new Date(row.rotated_at).toISOString(), '2026-12-20T00:00:00.000Z');
    await as(db, 'service_role');
    assert.equal((await db.query("select updated_by from public.ops_secrets")).rows[0].updated_by, admin);
  } finally { await db.close(); }
});

test('ops_rate_limit_hit allows the limit per user/action and is service-only', async () => {
  const db = await build();
  try {
    await as(db, 'authenticated', admin);
    await assert.rejects(db.query("select public.ops_rate_limit_hit($1, 'a', 10, interval '1 hour')", [admin]), { code: '42501' });
    await as(db, 'anon');
    await assert.rejects(db.query("select public.ops_rate_limit_hit($1, 'a', 10, interval '1 hour')", [admin]), { code: '42501' });
    await as(db, 'service_role');
    const hit = async (user, action) => (await db.query("select public.ops_rate_limit_hit($1, $2, 3, interval '1 hour') as ok", [user, action])).rows[0].ok;
    assert.deepEqual([await hit(admin, 'a'), await hit(admin, 'a'), await hit(admin, 'a'), await hit(admin, 'a')], [true, true, true, false]);
    assert.equal(await hit(member, 'a'), true);   // 다른 사용자는 따로 센다
    assert.equal(await hit(admin, 'b'), true);    // 다른 작업도 따로 센다
    await db.query("update public.ops_action_log set at = now() - interval '2 hours' where user_id = $1 and action = 'a'", [admin]);
    assert.equal(await hit(admin, 'a'), true);    // 한 시간이 지나면 다시 된다
  } finally { await db.close(); }
});

test('migration can be applied twice', async () => {
  const db = await build();
  try { await db.exec((await readFile(new URL(migration, dir), 'utf8')).replace(/^begin;|^commit;/gm, '')); } finally { await db.close(); }
});
