import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const [admin, groqUser, geminiUser, member] = [1, 2, 3, 4].map(
  (n) => `00000000-0000-0000-0000-00000000000${n}`,
);
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const target = '20261206090000_admin_key_errors_exclude_limits.sql';
const migration = (file) => readFile(new URL(file, migrations), 'utf8');

// admin-ops-more.test.mjs / feedback-resolved.test.mjs와 같은 순차 적용 도우미.
// 표를 흉내 내지 않고 이전 migration을 모두 적용한다.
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
  for (const id of [admin, groqUser, geminiUser, member]) {
    await db.query('insert into auth.users(id, email, last_sign_in_at) values ($1, $2, now())',
      [id, `${id.slice(-1)}@example.test`]);
  }
  await db.query('insert into public.admin_users(user_id) values ($1)', [admin]);
  await db.exec(`
    insert into public.user_ai_keys(user_id, provider, ciphertext, key_hint, model, error_at, last_error)
    values ('${groqUser}', 'groq', repeat('x',60), 'abcd', 'openai/gpt-oss-20b', now(), 'Groq 사용 한도를 넘었어요. 잠시 뒤 다시 시도해요.');
    insert into public.user_byok_keys(user_id, ciphertext, key_hint, error_at, last_error)
    values ('${geminiUser}', repeat('x',60), 'abcd', now(), 'Gemini 사용 한도를 넘었어요. 잠시 뒤 다시 시도해요.');
  `);
  return db;
}

const as = async (db, role = 'authenticated', sub = admin) => {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub]);
  await db.exec(`set role ${role}`);
};
const value = async (db, sql) => (await db.query(sql)).rows[0].value;
const overview = (db) => value(db, 'select public.admin_overview() as value');
const ops = (db) => value(db, 'select public.admin_ops_status() as value');
const users = async (db) => (await db.query("select * from public.admin_list_users('', 50, 0)")).rows;
const tableFor = (provider) => provider === 'groq' ? 'user_ai_keys' : 'user_byok_keys';
const userFor = (provider) => provider === 'groq' ? groqUser : geminiUser;
const rawStatus = async (db) => (await db.query(`
  select user_id, error_at, last_error, disabled_at from public.user_ai_keys
  union all select user_id, error_at, last_error, disabled_at from public.user_byok_keys order by 1
`)).rows;

test('admin key errors exclude limits and temporary failures in both key tables', async (t) => {
  const db = await setup(t);
  await as(db);
  const previousOverview = await overview(db);
  const previousOps = await ops(db);
  const previousUsers = await users(db);

  await t.test('previous definitions reproduce Groq and Gemini 429 false alarms', async () => {
    assert.equal(previousOps.ai.key_errors_24h, 2);
    assert.equal(previousUsers.filter((u) => u.ai_key_error).length, 2);
  });
  await db.exec('reset role');
  const rawBefore = await rawStatus(db);
  await db.exec(await migration(target));
  await as(db);

  await t.test('429 cooldown rows count as limited, and existing unrelated results stay the same', async () => {
    const currentOps = await ops(db);
    assert.equal(currentOps.ai.key_errors_24h, 0);
    assert.equal(currentOps.ai.limited_24h, 2);
    const { limited_24h: _limited, key_errors_24h: _errors, ...restAi } = currentOps.ai;
    assert.deepEqual({ ...currentOps, ai: { ...restAi, key_errors_24h: 2 } }, previousOps);
    const { limited_24h, key_errors_24h, ...restOverview } = await overview(db);
    assert.deepEqual([limited_24h, key_errors_24h], [2, 0]);
    assert.deepEqual(restOverview, previousOverview);
    assert.deepEqual(await users(db), previousUsers.map((u) => ({ ...u, ai_key_error: false })));
    await db.exec('reset role');
    assert.deepEqual(await rawStatus(db), rawBefore, 'cooldown timestamps and original status are untouched');
    const active = (await db.query('select * from public.admin_active_keys()')).rows;
    assert.equal(active.length, 2);
    assert.ok(active.every((k) => k.error_at === null));
  });

  const cases = [
    ['HTTP 429', 'HTTP 429 Too Many Requests', false, true, false],
    ['rate_limit classification without HTTP code', 'rate_limit', false, true, false],
    ['temporary provider/network/output failure', '{provider} 판정을 잠시 못 했어요. 다시 시도해요.', false, false, false],
    ['disabled rejected key', '{provider}가 이 키를 받아 주지 않아요. 키를 다시 등록해 주세요.', true, false, true],
    ['disabled unreadable key', '저장된 키를 읽지 못했어요. 다시 등록해 주세요.', true, false, true],
    ['other nonempty key error', '키를 다시 확인해 주세요.', true, false, false],
    ['timestamp alone without message', null, false, false, false],
    ['empty message', '   ', false, false, false],
    ['disabled status takes priority over limit wording', '{provider} 사용 한도를 넘었어요. 잠시 뒤 다시 시도해요.', true, false, true],
  ];
  for (const [label, message, error, limited, disabled] of cases) {
    await t.test(`${label}: both Groq and Gemini`, async () => {
      await db.exec('reset role');
      for (const provider of ['groq', 'gemini']) {
        await db.query(`update public.${tableFor(provider)} set error_at = now(),
          last_error = $1, disabled_at = case when $2 then now() end where user_id = $3`,
        [message?.replace('{provider}', provider === 'groq' ? 'Groq' : 'Gemini') ?? null, disabled, userFor(provider)]);
      }
      await as(db);
      const ai = (await ops(db)).ai;
      const summary = await overview(db);
      assert.deepEqual([ai.key_errors_24h, ai.limited_24h], [error ? 2 : 0, limited ? 2 : 0]);
      assert.deepEqual([summary.key_errors_24h, summary.limited_24h], [ai.key_errors_24h, ai.limited_24h]);
      assert.equal(ai.keys_active, disabled ? 0 : 2);
      assert.equal(summary.ai_key_users, disabled ? 0 : 2);
      const rows = (await users(db)).filter((u) => [groqUser, geminiUser].includes(u.user_id));
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.ai_key_error, error);
        assert.equal(row.has_ai_key, !disabled);
        assert.deepEqual(row.ai_providers, disabled ? [] : [row.user_id === groqUser ? 'groq' : 'gemini']);
      }
      assert.equal(Object.keys(rows[0]).some((key) => /cipher|hint|secret|last_error/.test(key)), false);
    });
  }

  await t.test('24-hour window excludes old errors and limits; disabled_at supplies a missing error timestamp', async () => {
    await db.exec(`reset role;
      update public.user_ai_keys set error_at = now() - interval '25 hours', disabled_at = null,
        last_error = 'Groq 사용 한도를 넘었어요. 잠시 뒤 다시 시도해요.';
      update public.user_byok_keys set error_at = now() - interval '25 hours',
        disabled_at = now() - interval '25 hours', last_error = '저장된 키를 읽지 못했어요. 다시 등록해 주세요.';
    `);
    await as(db);
    assert.deepEqual([(await ops(db)).ai.key_errors_24h, (await ops(db)).ai.limited_24h], [0, 0]);
    assert.ok((await users(db)).every((u) => !u.ai_key_error));
    await db.exec(`reset role; update public.user_byok_keys set error_at = null, disabled_at = now(), last_error = null;`);
    await as(db);
    assert.equal((await ops(db)).ai.key_errors_24h, 1);
    assert.equal((await overview(db)).key_errors_24h, 1);
    assert.equal((await users(db)).find((u) => u.user_id === geminiUser).ai_key_error, true);
  });

  await t.test('two keys on one user count per key, while active users and list flags remain per user', async () => {
    await db.exec(`reset role;
      update public.user_ai_keys set error_at = now(), disabled_at = null, last_error = '키를 다시 확인해 주세요.';
      update public.user_byok_keys set user_id = '${groqUser}', error_at = now(), disabled_at = null,
        last_error = 'Gemini 사용 한도를 넘었어요. 잠시 뒤 다시 시도해요.';
    `);
    await as(db);
    assert.deepEqual([(await ops(db)).ai.key_errors_24h, (await ops(db)).ai.limited_24h], [1, 1]);
    assert.equal((await ops(db)).ai.keys_active, 2);
    assert.equal((await overview(db)).ai_key_users, 1);
    const row = (await users(db)).find((u) => u.user_id === groqUser);
    assert.deepEqual([row.ai_key_error, row.ai_providers], [true, ['gemini', 'groq']]);
  });

  await t.test('admin RPC gates, private helpers and security settings remain closed', async () => {
    const calls = ['select public.admin_overview()', 'select public.admin_ops_status()', 'select * from public.admin_list_users()'];
    for (const [role, sub] of [['anon', ''], ['visitor', ''], ['authenticated', member], ['authenticated', '']]) {
      await as(db, role, sub);
      for (const sql of calls) await assert.rejects(db.query(sql), { code: '42501' }, `${role}: ${sql}`);
    }
    for (const role of ['anon', 'authenticated']) {
      await as(db, role, admin);
      for (const helper of ['admin_active_keys', 'admin_key_signals']) {
        await assert.rejects(db.query(`select * from public.${helper}()`), { code: '42501' });
      }
    }
    await db.exec('reset role');
    const rows = (await db.query(`select proname, prosecdef, proconfig from pg_proc
      where oid in ('public.admin_overview()'::regprocedure, 'public.admin_ops_status()'::regprocedure,
        'public.admin_list_users(text,integer,integer)'::regprocedure,
        'public.admin_active_keys()'::regprocedure, 'public.admin_key_signals()'::regprocedure)`)).rows;
    assert.equal(rows.length, 5);
    for (const row of rows) assert.deepEqual([row.prosecdef, row.proconfig], [true, ['search_path=""']], row.proname);
    await as(db);
    await Promise.all(calls.map((sql) => db.query(sql)));
  });

  await t.test('migration reapplies without data, result or permission changes', async () => {
    await as(db);
    const before = [await overview(db), await ops(db), await users(db)];
    await db.exec('reset role');
    const raw = await rawStatus(db);
    await db.exec(await migration(target));
    assert.deepEqual(await rawStatus(db), raw);
    await as(db);
    assert.deepEqual([await overview(db), await ops(db), await users(db)], before);
    await assert.rejects(db.query('select * from public.admin_key_signals()'), { code: '42501' });
  });
});
