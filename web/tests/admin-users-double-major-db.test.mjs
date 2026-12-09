import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const admin = id(1);
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const target = '20261209110000_admin_users_double_major.sql';
const migration = (file) => readFile(new URL(file, migrations), 'utf8');

// Reuse admin-key-errors-db.test.mjs's sequential migration setup pattern.
// That test's setup is private: keep the same bootstrap here, without importing
// its registered tests or mocking any public tables/functions.
async function setup(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls; create role visitor;
    create schema auth; create schema extensions;
    create table auth.users(
      id uuid primary key, email text, raw_user_meta_data jsonb default '{}',
      created_at timestamptz default now(), last_sign_in_at timestamptz, deleted_at timestamptz
    );
    create table auth.sessions(user_id uuid, refreshed_at timestamp, updated_at timestamptz, created_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);
  for (const file of (await readdir(migrations)).filter((n) => n.endsWith('.sql') && n <= target).sort()) {
    await db.exec(await migration(file));
  }
  return db;
}

async function as(db, role = 'authenticated', sub = admin) {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub]);
  await db.exec(`set role ${role}`);
}
const users = async (db) => (await db.query('select * from public.admin_list_users()')).rows;

test('admin_list_users double_majors lists second and later departments only', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into auth.users(id, email, last_sign_in_at)
    select ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'u' || n || '@example.test', now()
    from generate_series(1, 8) n;
    insert into public.admin_users(user_id) values ('${admin}');
    insert into public.user_profiles(user_id, programs) values
      ('${id(2)}', '[{"department":"소프트웨어학과"}]'),
      ('${id(3)}', '[{"department":"소프트웨어학과"},{"department":"경영학과"}]'),
      ('${id(4)}', '[{"department":"A"},{"department":"B"},{"department":"C"}]'),
      ('${id(5)}', '[{"department":"A"},{"department":null},{"department":"C"},{"department":""}]'),
      ('${id(6)}', '[]');
  `);
  await as(db);
  const by = Object.fromEntries((await users(db)).map((r) => [r.user_id, r.double_majors]));
  assert.deepEqual(by[id(1)], [], 'no profile');
  assert.deepEqual(by[id(2)], []);
  assert.deepEqual(by[id(3)], ['경영학과']);
  assert.deepEqual(by[id(4)], ['B', 'C']);
  assert.deepEqual(by[id(5)], ['C'], 'null/empty department skipped');
  assert.deepEqual(by[id(6)], []);
  assert.deepEqual(by[id(7)], [], 'no profile row');
  const cols = (await db.query('select * from public.admin_list_users()')).fields.map((f) => f.name);
  assert.equal(cols.at(-1), 'double_majors');
});

test('double_majors tolerates non-array programs and stays admin only', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into auth.users(id, email, last_sign_in_at) values ('${admin}', 'a@example.test', now()), ('${id(2)}', 'b@example.test', now());
    insert into public.admin_users(user_id) values ('${admin}');
  `);
  let stored = true;
  try {
    await db.exec(`insert into public.user_profiles(user_id, programs) values ('${id(2)}', '{"department":"X"}')`);
  } catch { stored = false; }
  await as(db);
  const rows = await users(db);
  assert.deepEqual(rows.find((r) => r.user_id === id(2)).double_majors, []);
  await as(db, 'authenticated', id(2));
  await assert.rejects(users(db));
  await as(db, 'anon');
  await assert.rejects(users(db));
  t.diagnostic(`non-array programs insertable: ${stored}`);
});
