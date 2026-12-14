import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const admin = id(1);
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const target = '20261209120000_client_error_log.sql';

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
    await db.exec(await readFile(new URL(file, migrations), 'utf8'));
  }
  await db.exec(`insert into auth.users(id, email) values ('${admin}', 'a@example.test'), ('${id(2)}', 'b@example.test');
    insert into public.admin_users(user_id) values ('${admin}');`);
  return db;
}
async function as(db, role, sub = null) {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub ?? '']);
  await db.exec(`set role ${role}`);
}
const report = (db, kind, message, stack = null, route = null, version = null, ua = null) =>
  db.query('select public.report_client_error($1,$2,$3,$4,$5,$6)', [kind, message, stack, route, version, ua]);
const rows = async (db) => { await db.exec('reset role'); return (await db.query('select * from public.client_error_log order by id')).rows; };

test('anon can report but cannot read the tables directly', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  await report(db, 'error', 'boom', 'Error: boom\n at a (app.js:1:1)', 'list', 'abc1234', 'Chrome 모바일');
  await assert.rejects(db.query('select * from public.client_error_log'), /permission denied/);
  await assert.rejects(db.query('select * from public.client_error_rate'), /permission denied/);
  await assert.rejects(db.query('select public.purge_client_errors()'), /permission denied/);
  assert.equal((await rows(db)).length, 1);
  const r = (await rows(db))[0];
  assert.deepEqual([r.kind, r.route, r.version, r.ua_family, r.count], ['error', 'list', 'abc1234', 'Chrome 모바일', 1]);
  // 사용자 식별 열은 없다.
  assert.deepEqual(Object.keys(r).sort(), ['count', 'day', 'fingerprint', 'first_seen', 'id', 'kind', 'last_seen', 'message', 'route', 'stack', 'ua_family', 'version']);
});

test('lengths are cut and invalid kinds are rejected', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  await report(db, 'handled', 'm '.repeat(450), 's '.repeat(2500), 'r '.repeat(100), 'v '.repeat(100), 'u '.repeat(100));
  const r = (await rows(db))[0];
  assert.deepEqual([r.message.length, r.stack.length, r.route.length, r.version.length, r.ua_family.length], [300, 1500, 60, 40, 40]);
  await as(db, 'anon');
  await assert.rejects(report(db, 'bogus', 'x'), /invalid_kind/);
  await assert.rejects(report(db, null, 'x'), /invalid_kind/);
  assert.equal((await rows(db)).length, 1);
});

test('emails, tokens and url queries are masked on the server too', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  await report(db, 'error', 'fail for me@example.com at https://x.pages.dev/?notice=1#a token eyJhbGciOi.eyJzdWIiOiIx.abc_def and ' + 'k'.repeat(40));
  const m = (await rows(db))[0].message;
  assert.ok(!m.includes('me@example.com') && !m.includes('notice=1') && !m.includes('eyJ') && !m.includes('kkkkkkkk'), m);
  assert.match(m, /\[email\]/);
});

test('same error is grouped per day with a cap of 500', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  for (let i = 0; i < 3; i += 1) await report(db, 'error', 'same', 'E\n at x');
  await report(db, 'error', 'other', 'E\n at x');
  await report(db, 'rejection', 'same', 'E\n at x');
  let r = await rows(db);
  assert.equal(r.length, 3);
  assert.equal(r.find((x) => x.message === 'same' && x.kind === 'error').count, 3);
  await db.exec('reset role');
  await db.exec(`update public.client_error_log set count = 499 where message = 'same' and kind = 'error'`);
  await as(db, 'anon');
  await report(db, 'error', 'same', 'E\n at x'); await report(db, 'error', 'same', 'E\n at x');
  r = await rows(db);
  assert.equal(r.find((x) => x.message === 'same' && x.kind === 'error').count, 500);
});

test('global rate limit silently drops calls over 120 per minute and writes nothing once over', async (t) => {
  const db = await setup(t);
  await db.exec(`insert into public.client_error_rate(minute, n) values (date_trunc('minute', now()), 119)`);
  await as(db, 'anon');
  await report(db, 'error', 'a'); // 120번째: 저장
  await report(db, 'error', 'b'); // 121번째: 버림, 호출 수도 그대로
  await report(db, 'error', 'c');
  assert.deepEqual((await rows(db)).map((x) => x.message), ['a']);
  await db.exec('reset role');
  assert.equal((await db.query('select n from public.client_error_rate')).rows[0].n, 120);
});

test('new fingerprints per day are capped at 1500 while existing ones still count up', async (t) => {
  const db = await setup(t);
  await db.exec(`insert into public.client_error_log(fingerprint, day, kind, message)
    select 'f' || n, (now() at time zone 'Asia/Seoul')::date, 'error', 'm' || n from generate_series(1, 1500) n`);
  await as(db, 'anon');
  await report(db, 'error', 'brand new');
  await db.exec('reset role');
  assert.equal((await db.query(`select count(*)::int as n from public.client_error_log`)).rows[0].n, 1500);
  await db.exec(`update public.client_error_log set fingerprint = md5('error|already|'), message = 'already' where fingerprint = 'f1'`);
  await as(db, 'anon');
  await report(db, 'error', 'already');
  await db.exec('reset role');
  assert.equal((await db.query(`select count from public.client_error_log where message = 'already'`)).rows[0].count, 2);
});

test('conflict keeps the first route, version and browser; only count and last_seen change', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  await report(db, 'error', 'same', 'E\n at x', 'list', 'v1', 'Chrome');
  await report(db, 'error', 'same', 'E\n at x', 'settings', 'v2', 'Safari');
  const r = (await rows(db))[0];
  assert.deepEqual([r.count, r.route, r.version, r.ua_family], [2, 'list', 'v1', 'Chrome']);
});

test('huge inputs are cut before the regexes run, and extension urls / relative queries are masked', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  const started = Date.now();
  await report(db, 'error', ('a@b.c?x=1 /p?q=1 ' + 'z'.repeat(50)).repeat(20000), 'S\n' + 'chrome-extension://abcd/x.js?y=1 '.repeat(20000));
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);
  const r = (await rows(db))[0];
  assert.ok(r.message.length <= 300 && r.stack.length <= 1500);
  assert.ok(!r.stack.includes('chrome-extension://') && !r.message.includes('?q=1'));
});

test('non-admin cannot list; admin lists newest window sorted by count', async (t) => {
  const db = await setup(t);
  await as(db, 'anon');
  for (let i = 0; i < 3; i += 1) await report(db, 'error', 'often', 'E\n at often', 'list', 'v1', 'Chrome');
  await report(db, 'react', 'once', 'E\n at once', 'settings', 'v1', 'Safari');
  await db.exec('reset role');
  await db.exec(`insert into public.client_error_log(fingerprint, day, kind, message, last_seen, first_seen, count)
    values ('old', current_date - 5, 'error', 'old one', now() - interval '5 days', now() - interval '5 days', 9)`);
  await as(db, 'authenticated', id(2));
  await assert.rejects(db.query('select * from public.admin_list_client_errors()'), /admin_only/);
  await as(db, 'anon');
  await assert.rejects(db.query('select * from public.admin_list_client_errors()'), /permission denied/);
  await as(db, 'authenticated', admin);
  const list = (await db.query('select * from public.admin_list_client_errors()')).rows;
  assert.deepEqual(list.map((x) => [x.message, x.count]), [['often', 3], ['once', 1]]);
  assert.deepEqual(Object.keys(list[0]), ['kind', 'message', 'stack', 'route', 'version', 'ua_family', 'count', 'first_seen', 'last_seen']);
  const wide = (await db.query('select * from public.admin_list_client_errors(240, 1)')).rows;
  assert.deepEqual(wide.map((x) => x.message), ['old one']);
});

test('purge_client_errors deletes only rows older than 14 days', async (t) => {
  const db = await setup(t);
  await db.exec(`insert into public.client_error_log(fingerprint, day, kind, message, last_seen) values
    ('a', current_date, 'error', 'new', now()), ('b', current_date - 20, 'error', 'old', now() - interval '15 days')`);
  await as(db, 'service_role');
  assert.equal((await db.query('select public.purge_client_errors() as n')).rows[0].n, 1);
  assert.deepEqual((await rows(db)).map((x) => x.message), ['new']);
});

test('only operations can resolve observed errors; recurrence starts fresh and stale resolutions do not hide it', async t => {
  const db = await setup(t);
  const sql = await readFile(new URL('20261214120000_resolve_client_errors.sql', migrations), 'utf8');
  await db.exec(sql);
  await db.exec(sql);
  await as(db, 'anon');
  await report(db, 'error', 'same', null, 'settings', 'old');
  await report(db, 'error', 'same');
  await report(db, 'error', 'other');
  await db.exec('reset role');
  await db.exec(`insert into public.client_error_log (fingerprint, day, kind, message, last_seen)
    select fingerprint, day - 1, kind, message, last_seen - interval '1 day'
    from public.client_error_log where message = 'same'`);
  const { fingerprint, observed } = (await db.query(`select fingerprint, last_seen::text as observed
    from public.client_error_log where message = 'same' order by last_seen desc limit 1`)).rows[0];
  const resolve = () => db.query('select public.resolve_client_error($1,$2) as n', [fingerprint, observed]);
  for (const role of ['anon', 'authenticated']) {
    await as(db, role, admin);
    await assert.rejects(resolve(), /permission denied/);
  }
  const list = async () => {
    await as(db, 'authenticated', admin);
    return (await db.query('select * from public.admin_list_client_errors()')).rows;
  };
  assert.equal((await list()).find(r => r.message === 'same').count, 3);
  await as(db, 'service_role');
  assert.equal((await resolve()).rows[0].n, 2);
  assert.equal((await resolve()).rows[0].n, 0);
  assert.deepEqual((await list()).map(r => r.message), ['other']);
  await as(db, 'anon');
  await report(db, 'error', 'same', null, 'home', 'new');
  await as(db, 'service_role');
  assert.equal((await resolve()).rows[0].n, 0);
  const again = (await list()).find(r => r.message === 'same');
  assert.deepEqual([again.count, again.version, again.route], [1, 'new', 'home']);
  assert.deepEqual(again.first_seen, again.last_seen);
  assert.equal((await rows(db)).length, 3);
});
