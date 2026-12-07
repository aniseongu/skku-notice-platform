import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const admin = id(1);
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const target = '20261207100000_admin_users_flags_fast.sql';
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
  for (const file of (await readdir(migrations)).filter((n) => n.endsWith('.sql') && n < target).sort()) {
    await db.exec(await migration(file));
  }
  return db;
}

async function as(db, role = 'authenticated', sub = admin) {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub]);
  await db.exec(`set role ${role}`);
}
const users = async (db, query = '', limit = 50, offset = 0, filter = null) =>
  (await db.query('select * from public.admin_list_users($1, $2, $3, $4)', [query, limit, offset, filter])).rows;
const legacy = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => !['dormant', 'sanction'].includes(key)));
const indexes = async (db) => (await db.query(`select schemaname, tablename, indexname, indexdef
  from pg_indexes where schemaname in ('public', 'auth') order by 1,2,3`)).rows;
const dataSnapshot = async (db) => {
  const tables = ['auth.users', 'auth.sessions', 'public.user_profiles', 'public.user_push_subscriptions',
    'public.user_source_subscriptions', 'public.user_notice_states', 'public.user_ai_keys', 'public.user_byok_keys',
    'public.team_posts', 'public.team_reports', 'public.qe_posts', 'public.qe_reports', 'public.user_blocks', 'public.qe_blocks'];
  return Promise.all(tables.map(async (table) => (await db.query(`select md5(coalesce(
    string_agg(to_jsonb(t)::text, '' order by to_jsonb(t)::text), '')) as hash from ${table} t`)).rows[0]));
};

test('admin user flags preserve existing results and enforce admin-only access', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into auth.users(id, email, raw_user_meta_data, created_at, last_sign_in_at)
    select ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
      'fixture' || n || '@example.test', jsonb_build_object('name', 'Member ' || n),
      '2026-01-01'::timestamptz + n * interval '1 day', now() - interval '40 days'
    from generate_series(1, 12) n;
    insert into public.admin_users(user_id) values ('${admin}');
    update auth.users set last_sign_in_at = now() where id in ('${admin}', '${id(3)}', '${id(4)}');
    update auth.users set last_sign_in_at = null where id = '${id(10)}';
    update auth.users set deleted_at = now() where id = '${id(12)}';
    insert into auth.sessions values
      ('${id(6)}', (now() - interval '1 day') at time zone 'UTC', now() - interval '40 days', null),
      ('${id(6)}', (now() - interval '35 days') at time zone 'UTC', null, null),
      ('${id(7)}', null, now() - interval '1 day', null),
      ('${id(8)}', null, null, now() - interval '1 day');
    insert into public.user_push_subscriptions(user_id, endpoint, p256dh, auth_secret)
      values ('${id(5)}', 'https://fcm.googleapis.com/fixture', repeat('a',87), repeat('b',22));
    insert into public.platform_sources(id, name, url) values ('flags-fixture', 'Fixture', 'https://example.test');
    insert into public.platform_notices(id, source_id, title, url, article_no, posted_on, first_seen)
      values ('flags-fixture/1', 'flags-fixture', 'Fixture', 'https://example.test/notice', '1', current_date, now());
    insert into public.user_source_subscriptions(user_id, source_id) values ('${id(2)}', 'flags-fixture');
    insert into public.user_notice_states(user_id, notice_id, is_saved)
      values ('${id(2)}', 'flags-fixture/1', true), ('${id(3)}', 'flags-fixture/1', false);
    insert into public.user_profiles(user_id, onboarded_at, programs)
      values ('${id(2)}', now(), '[{"department":"Fixture"}]');
    insert into public.user_ai_keys(user_id, provider, ciphertext, key_hint, model, error_at, last_error)
      values ('${id(2)}', 'groq', repeat('x',60), 'abcd', 'openai/gpt-oss-20b', now(), 'HTTP 429');
    insert into public.user_byok_keys(user_id, ciphertext, key_hint, error_at, last_error, disabled_at)
      values ('${id(2)}', repeat('x',60), 'abcd', now(), 'key rejected', now());
    insert into public.team_posts(id, owner_id, notice_id, notice_title, role, capacity, intro, closes_at)
      values ('${id(101)}', '${id(2)}', 'flags-fixture/1', 'Fixture', 'Role', 2, 'Fixture', now() + interval '2 days'),
             ('${id(102)}', '${id(2)}', 'other', 'Fixture', 'Role', 2, 'Fixture', now() + interval '2 days'),
             ('${id(103)}', '${id(3)}', 'flags-fixture/1', 'Fixture', 'Role', 2, 'Fixture', now() + interval '2 days');
    insert into public.qe_posts(id, kind, user_id, question_notice_id, parent_id, body)
      values ('${id(201)}', 'question', '${id(2)}', 'flags-fixture/1', null, 'Question'),
             ('${id(202)}', 'question', '${id(2)}', 'flags-fixture/1', '${id(201)}', 'Answer');
    insert into public.qe_series(id) values ('${id(301)}');
    insert into public.qe_posts(id, kind, user_id, series_id, notice_id_snapshot,
      notice_title_snapshot, notice_board_snapshot, satisfaction)
      values ('${id(203)}', 'experience', '${id(2)}', '${id(301)}', 'flags-fixture/1', 'Fixture', 'Fixture', 4);
  `);
  for (const reporter of [8, 9, 10]) {
    await as(db, 'authenticated', id(reporter));
    await db.query('select public.team_report($1)', [id(101)]);
    await db.query('select public.qe_report($1)', [id(201)]);
  }
  await db.exec(`reset role;
    select public.moderation_set_hidden('answer', '${id(202)}', true);
    select public.moderation_set_hidden('experience', '${id(203)}', true);
    select public.moderation_set_hidden('team', '${id(102)}', true);
    update public.team_posts set deleted_at = now() where id = '${id(102)}';
    insert into public.team_reports(post_id, reporter_id) values ('${id(103)}', '${id(8)}');
    insert into public.user_blocks(blocker_id, blocked_id)
      values ('${id(8)}', '${id(2)}'), ('${id(2)}', '${admin}'), ('${id(8)}', '${id(4)}');
    insert into public.qe_blocks(blocker_id, blocked_id)
      values ('${id(8)}', '${id(2)}'), ('${id(9)}', '${id(2)}');
  `);
  await as(db);
  const before = (await db.query('select * from public.admin_list_users()')).rows;
  const beforeTypes = (await db.query('select * from public.admin_list_users() limit 0')).fields;
  await db.exec('reset role');
  const initialIndexes = await indexes(db);
  const initialData = await dataSnapshot(db);
  await db.exec(await migration(target));
  assert.deepEqual(await indexes(db), initialIndexes);
  assert.deepEqual(await dataSnapshot(db), initialData);
  await as(db);

  await t.test('old columns, order, types, names, counts, timestamps and key classification match exactly', async () => {
    const result = await db.query('select * from public.admin_list_users()');
    assert.deepEqual(result.rows.map(legacy), before);
    assert.deepEqual(result.fields.slice(0, beforeTypes.length), beforeTypes);
    assert.deepEqual(result.fields.slice(beforeTypes.length).map((f) => [f.name, f.dataTypeID]),
      [['dormant', 16], ['sanction', 3802]]);
    const row = result.rows.find((u) => u.user_id === id(2));
    assert.deepEqual([row.subscriptions, row.devices, row.saved, row.has_ai_key, row.ai_providers, row.ai_key_error],
      [1, 0, 1, true, ['groq'], true]);
    assert.ok(result.rows.every((u) => u.user_id !== id(12)));
  });

  await t.test('dormant exactly matches dormant_user_ids(21), including sessions, no activity and devices', async () => {
    await db.exec('reset role; set timezone = \'Asia/Seoul\'');
    const expected = (await db.query('select public.dormant_user_ids(21) as id')).rows.map((r) => r.id).sort();
    await as(db);
    const rows = await users(db);
    assert.deepEqual(rows.filter((u) => u.dormant).map((u) => u.user_id).sort(), expected);
    assert.deepEqual(expected, [id(2), id(9), id(10), id(11)]);
    for (const n of [5, 6, 7, 8]) assert.equal(rows.find((u) => u.user_id === id(n)).dormant, false);
    // JSON timestamp text depends on TimeZone; restore it before data hashes.
    await db.exec("set timezone = 'UTC'");
  });

  await t.test('21-day boundary is strict; a device prevents dormancy even without activity', async () => {
    await db.exec('reset role; begin');
    try {
      await db.exec(`update auth.users set last_sign_in_at = now() - interval '21 days' where id = '${id(11)}';
        update auth.users set last_sign_in_at = null where id = '${id(5)}'`);
      await as(db);
      assert.equal((await users(db)).find((u) => u.user_id === id(11)).dormant, false);
      assert.equal((await users(db)).find((u) => u.user_id === id(5)).dormant, false);
      await db.exec(`reset role; update auth.users set last_sign_in_at = last_sign_in_at - interval '1 microsecond' where id = '${id(11)}'`);
      await as(db);
      assert.equal((await users(db)).find((u) => u.user_id === id(11)).dormant, true);
    } finally { await db.exec('rollback'); await as(db); }
  });

  await t.test('sanctions count received signals without multiplying reports by posts or duplicate blockers', async () => {
    const rows = await users(db);
    assert.deepEqual(rows.find((u) => u.user_id === id(2)).sanction, {
      hidden_posts: 5, team_hidden_posts: 2, qe_hidden_posts: 3,
      reports_received: 6, team_reports_received: 3, qe_reports_received: 3,
      blocked_by_users: 2, team_blocked_by_users: 1, qe_blocked_by_users: 2,
    });
    const clean = rows.find((u) => u.user_id === id(10)).sanction;
    assert.ok(Object.values(clean).every((n) => n === 0));
    assert.ok(rows.every((u) => Object.values(u.sanction).every((v) => typeof v === 'number')));
    assert.equal(rows.find((u) => u.user_id === id(3)).sanction.reports_received, 1);
    assert.equal(rows.find((u) => u.user_id === id(4)).sanction.blocked_by_users, 1);
    assert.equal(rows.find((u) => u.user_id === id(2)).sanction.team_blocked_by_users, 1, 'outgoing block excluded');
  });

  await t.test('filters apply before total/offset/limit and combine with literal case-insensitive search', async () => {
    const all = await users(db);
    for (const filter of ['dormant', 'sanctioned']) {
      const wanted = all.filter((u) => filter === 'dormant' ? u.dormant
        : u.sanction.hidden_posts + u.sanction.reports_received + u.sanction.blocked_by_users > 0);
      const filtered = await users(db, '', 50, 0, filter);
      assert.deepEqual(filtered, wanted.map((u) => ({ ...u, total: wanted.length })));
      assert.deepEqual(await users(db, '', 1, 1, filter), filtered.slice(1, 2));
    }
    assert.equal((await users(db, '  MEMBER 2  ', 50, 0, 'dormant'))[0].user_id, id(2));
    assert.deepEqual(await users(db, '%'), []);
    assert.deepEqual(await users(db, 'absent', 50, 0, 'sanctioned'), []);
    assert.deepEqual(await users(db, '', 50, 999, 'dormant'), []);
    assert.deepEqual(await users(db, null, null, null), all);
    assert.deepEqual(await users(db, '', 0, -1), all.slice(0, 1));
    await assert.rejects(users(db, '', 50, 0, 'unknown'), { code: '22023' });
  });

  await t.test('existing positional and named calls resolve to one defaulted four-argument function', async () => {
    const all = await users(db);
    for (const call of ["''", "'',50", "'',50,0", "p_query => '', p_limit => 50, p_offset => 0"]) {
      assert.deepEqual((await db.query(`select * from public.admin_list_users(${call})`)).rows, all);
    }
    assert.deepEqual((await db.query("select * from public.admin_list_users(p_filter => 'dormant')")).rows,
      await users(db, '', 50, 0, 'dormant'));
    await db.exec('reset role');
    const procs = (await db.query(`select pronargs, pronargdefaults, prosecdef, provolatile, proconfig
      from pg_proc where pronamespace = 'public'::regnamespace and proname = 'admin_list_users'`)).rows;
    assert.deepEqual(procs, [{ pronargs: 4, pronargdefaults: 4, prosecdef: true, provolatile: 's', proconfig: ['search_path=""'] }]);
    await as(db);
  });

  await t.test('anon, ordinary users, missing identities and service_role cannot read admin flags', async () => {
    for (const [role, sub] of [['anon', admin], ['visitor', admin], ['authenticated', id(10)],
      ['authenticated', ''], ['service_role', admin]]) {
      await as(db, role, sub);
      await assert.rejects(users(db), { code: '42501' });
      await assert.rejects(users(db, '', 1, 0, 'dormant'), { code: '42501' });
      await assert.rejects(users(db, '', 1, 0, 'unknown'), { code: '42501' });
    }
    await as(db);
    for (const helper of ['admin_activity()', 'dormant_user_ids(21)', 'admin_key_signals()']) {
      await assert.rejects(db.query(`select * from public.${helper}`), { code: '42501' });
    }
  });

  await t.test('restoring a post clears retained reports; unblocking removes current signals', async () => {
    await db.exec('reset role; begin');
    try {
      await db.exec(`select public.moderation_set_hidden('question', '${id(201)}', false);
        delete from public.user_blocks where blocked_id = '${id(2)}';`);
      await as(db);
      const row = (await users(db)).find((u) => u.user_id === id(2));
      assert.deepEqual([row.sanction.hidden_posts, row.sanction.reports_received, row.sanction.blocked_by_users], [4, 3, 2]);
      await db.exec(`reset role; delete from public.qe_blocks where blocked_id = '${id(2)}'`);
      await as(db);
      assert.equal((await users(db)).find((u) => u.user_id === id(2)).sanction.blocked_by_users, 0);
    } finally { await db.exec('rollback'); await as(db); }
  });

  await t.test('EXPLAIN confirms sessions and private key signals are each evaluated once per list', async () => {
    await db.exec('reset role');
    const sql = await migration(target);
    const body = sql.split('return query')[1].split('end $$;')[0].trim().replace(/;$/, '')
      .replaceAll('q is null', '$1::text is null').replaceAll('lower(q)', 'lower($1::text)')
      .replaceAll('p_limit', '$2::integer').replaceAll('p_offset', '$3::integer').replaceAll('p_filter', '$4::text');
    const result = await db.query(`explain (analyze, buffers, format json) ${body}`, [null, 50, 0, null]);
    const walk = (plan) => [plan, ...(plan.Plans ?? []).flatMap(walk)];
    const nodes = walk(result.rows[0]['QUERY PLAN'][0].Plan);
    const sessions = nodes.filter((p) => p['Relation Name'] === 'sessions');
    const keys = nodes.filter((p) => p['Function Name'] === 'admin_key_signals');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]['Actual Loops'], 1);
    assert.equal(keys.length, 1);
    assert.equal(keys[0]['Actual Loops'], 1);
    await as(db);
  });

  await t.test('migration is reapplicable, adds no indexes and performs no user-data writes', async () => {
    const beforeRows = await users(db);
    await db.exec('reset role');
    await db.exec(await migration(target));
    assert.deepEqual(await indexes(db), initialIndexes);
    assert.deepEqual(await dataSnapshot(db), initialData);
    await as(db);
    assert.deepEqual(await users(db), beforeRows);
    const sql = await migration(target);
    assert.ok(sql.startsWith('begin;\n'));
    assert.match(sql, /set local lock_timeout = '3s'/);
    assert.match(sql, /set local statement_timeout = '60s'/);
    assert.ok(sql.trimEnd().endsWith('commit;'));
  });
});
