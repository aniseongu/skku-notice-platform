import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

const admin = '00000000-0000-0000-0000-000000000001';
const member = '00000000-0000-0000-0000-000000000002';
const dormant = '00000000-0000-0000-0000-000000000004';

async function setup(t) {
  const db = new PGlite();
  await installStorageFixture(db);
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key, last_sign_in_at timestamptz, deleted_at timestamptz);
    create table auth.sessions(
      user_id uuid references auth.users,
      refreshed_at timestamp, updated_at timestamptz, created_at timestamptz
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    insert into auth.users(id, last_sign_in_at) values
      ('${admin}', now()), ('${member}', now()), ('${dormant}', now() - interval '22 days');
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);
  const migrations = new URL('../../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, migrations), 'utf8'));
  }
  await db.exec(`insert into public.admin_users values ('${admin}');`);
  return db;
}

const record = (db, worker, age, run) => db.query(
  `select public.admin_record_ops_run($1, now() - $2::interval - interval '10 seconds',
    now() - $2::interval, $3::jsonb)`,
  [worker, age, JSON.stringify(run)],
);
const limits = (db, counts) => db.query('select public.admin_record_ops_ai_limits($1)', [JSON.stringify(counts)]);
const read = async (db) => (await db.query('select public.admin_ops_more() as value')).rows[0].value;
const asAdmin = (db) => db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);

test('admin periods match the hourly crawl and half-hourly OCR, and the migration can run twice', async (t) => {
  const db = await setup(t);
  const file = new URL('../../supabase/migrations/20270102100000_worker_periods.sql', import.meta.url);
  const source = async (name) => (await db.query('select prosrc from pg_proc where proname = $1', [name])).rows[0].prosrc;
  const before = [await source('admin_ops_more'), await source('admin_ops_status')];
  assert.match(before[0], /\('crawl', 3600\)/); assert.match(before[0], /\('ocr', 1800\)/); assert.match(before[0], /\('push', 1800\)/);
  assert.match(before[1], /u\.created_at < now\(\) - interval '2 hours'/);
  await db.exec(await readFile(file, 'utf8'));
  assert.deepEqual([await source('admin_ops_more'), await source('admin_ops_status')], before);
});

test('editing a notice sends its already-read images back to the OCR queue, but not skipped or other images', async (t) => {
  const db = await setup(t);
  await db.exec(`reset role;
    insert into public.platform_sources(id, name, url) values ('img', 'I', 'https://example.test/img') on conflict do nothing;
    insert into public.platform_notices(id, source_id, article_no, title, url, posted_on, first_seen) values
      ('img/1', 'img', '1', 'A', 'https://example.test/1', current_date, now()), ('img/2', 'img', '2', 'B', 'https://example.test/2', current_date, now());
    insert into public.platform_ocr_cache(content_sha256, engine_version, extracted_text) values ('${'a'.repeat(64)}', 'v', 'x');
    insert into public.platform_notice_images(notice_id, image_url, status, content_sha256, engine_version, last_attempt_at) values
      ('img/1', 'https://example.test/a.png', 'ready', '${'a'.repeat(64)}', 'v', now() - interval '1 day'),
      ('img/1', 'https://example.test/skip.png', 'ready', '${'a'.repeat(64)}', 'v', '9999-01-01T00:00:00Z'),
      ('img/2', 'https://example.test/b.png', 'ready', '${'a'.repeat(64)}', 'v', now() - interval '1 day');`);
  const due = async () => (await db.query(`select image_url from public.platform_notice_images where notice_id like 'img/%' and last_attempt_at is null`)).rows.map((r) => r.image_url);
  await db.exec(`update public.platform_notices set fetched_at = now() where id = 'img/1'`);
  assert.deepEqual(await due(), [], 'a routine re-read is not an edit');
  await db.exec(`update public.platform_notices set changed_at = now(), change_kind = '본문' where id = 'img/1'`);
  assert.deepEqual(await due(), ['https://example.test/a.png']);
});

test('admin gates and table ACLs also apply with permissive default privileges', async (t) => {
  const db = await setup(t);
  const tables = ['admin_ops_workers', 'admin_ops_run_events', 'admin_ops_storage', 'admin_ops_ai_days'];
  for (const table of tables) {
    const meta = (await db.query(`select relrowsecurity,
      (select count(*)::int from pg_policy where polrelid = oid) as policies
      from pg_class where oid = $1::regclass`, [`public.${table}`])).rows[0];
    assert.deepEqual(meta, { relrowsecurity: true, policies: 0 });
  }
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await db.exec(`set role ${role}; set request.jwt.claim.sub = '${member}';`);
    await assert.rejects(read(db), { code: '42501' });
    for (const table of tables) {
      await assert.rejects(db.query(`select * from public.${table}`), { code: '42501' });
      const acl = (await db.query(`select has_table_privilege(current_user, $1,
        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as allowed`, [`public.${table}`])).rows[0];
      assert.equal(acl.allowed, false);
    }
    await assert.rejects(db.query("select public.admin_observe_ops_workers('{}')"), { code: '42501' });
    if (role !== 'service_role') {
      await assert.rejects(record(db, 'push', '1 minute', {}), { code: '42501' });
      await assert.rejects(limits(db, []), { code: '42501' });
    }
  }
  await record(db, 'push', '1 minute', { duration_ms: 7, candidate_ms: 4 });
  await limits(db, []);
  await asAdmin(db);
  assert.equal((await read(db)).workers.push.candidate_ms, 4);
  await assert.rejects(record(db, 'push', '1 minute', {}), { code: '42501' });
});

test('retains the last failure, uses systemd for missed runs, and detects sampler gaps and recovery', async (t) => {
  const db = await setup(t);
  await db.exec('set role service_role');
  await record(db, 'push', '85 minutes', { stage: 'candidate_lookup', kind: 'StoreError',
    sqlstate: '57014', duration_ms: 8032, candidate_ms: 8001, message: 'redaction-marker' });
  await record(db, 'push', '80 minutes', { duration_ms: 42, candidate_ms: 12 });
  await record(db, 'push', '90 minutes', { stage: 'claim', kind: 'StoreError', sqlstate: 'unlisted' });
  await record(db, 'status', '5 minutes', { stage: 'snapshot_save', kind: 'StoreError', sqlstate: '57014' });
  await record(db, 'jasoseol', '1 minute', { stage: 'redaction-marker', kind: 'redaction-marker', sqlstate: 'redaction-marker' });
  await db.exec(`
    select public.admin_record_server_status(jsonb_build_object('units', jsonb_build_object(
      'judge', jsonb_build_object('active', 'failed', 'result', 'timeout',
        'started_at', now() - interval '30 minutes', 'finished_at', now() - interval '25 minutes'),
      'sampler', jsonb_build_object('active', 'active', 'started_at', now() - interval '5 minutes'),
      'gcal', jsonb_build_object('timer_started_at', now() - interval '3 hours')
    )));
  `);
  await asAdmin(db);
  let result = await read(db);
  assert.equal(result.workers.push.overdue, true);
  assert.equal(result.workers.push.candidate_ms, 12);
  assert.ok(result.workers.push.last_success_at);
  assert.deepEqual(result.workers.push.last_failure, {
    at: result.workers.push.last_failure.at,
    stage: 'candidate_lookup', kind: 'StoreError', sqlstate: '57014', duration_ms: 8032, candidate_ms: 8001,
  });
  assert.equal(result.workers.judge.last_failure.kind, 'Timeout');
  assert.equal(result.workers.status.overdue, false);
  assert.equal(result.workers.status.last_failure.stage, 'snapshot_save');
  assert.equal(result.workers.gcal.overdue, true);
  assert.equal(result.workers.sampler.overdue, true);
  assert.equal(result.workers.sampler.last_failure.kind, 'SampleMissing');
  assert.equal(result.workers.jasoseol.last_failure.kind, 'OtherError');
  assert.equal(JSON.stringify(result).includes('redaction-marker'), false);

  await db.exec(`
    set role service_role;
    select public.admin_record_server_sample(30, 40, 0.5);
    select public.admin_record_server_status(jsonb_build_object('units', jsonb_build_object(
      'judge', jsonb_build_object('active', 'inactive', 'result', 'success',
        'started_at', now() - interval '5 minutes', 'finished_at', now() - interval '4 minutes'),
      'push', jsonb_build_object('active', 'inactive', 'result', 'success',
        'started_at', now() - interval '80 minutes 11 seconds', 'finished_at', now() - interval '79 minutes')
    )));
  `);
  await asAdmin(db);
  result = await read(db);
  assert.equal(result.workers.sampler.overdue, false);
  assert.equal(result.workers.sampler.last_failure.kind, 'SampleMissing');
  assert.equal(result.workers.judge.overdue, false);
  assert.ok(result.workers.judge.last_success_at);
  assert.equal(result.workers.judge.last_failure.kind, 'Timeout');
  assert.equal(result.workers.push.candidate_ms, 12);
});

test('delivery reasons, rolling expiry buckets and recent collection failures use bounded aggregates', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into public.platform_sources(id, name, url) values ('school','school','https://example.test/');
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || n, 'school', n::text, 'fixture', 'https://example.test/', now(), now()
      from generate_series(1, 4) n;
    insert into public.user_push_subscriptions(id,user_id,endpoint,p256dh,auth_secret)
      values ('00000000-0000-0000-0000-000000000003','${member}','https://fcm.googleapis.com/fixture',
        repeat('A',87),repeat('A',22));
    insert into public.user_notification_history(user_id,subscription_id,notice_id,kind,status,deferred_at,updated_at)
      values ('${member}','00000000-0000-0000-0000-000000000003','school/1','new_notice','pending',null,now()),
       ('${member}','00000000-0000-0000-0000-000000000003','school/2','new_notice','pending',now(),now()),
       ('${member}','00000000-0000-0000-0000-000000000003','school/3','new_notice','failed',null,now()),
       ('${member}','00000000-0000-0000-0000-000000000003','school/4','new_notice','failed',null,now()-interval '25 hours');
    set role service_role;
  `);
  await record(db, 'push', '1 hour', { expired_404: 2, expired_410: 1 });
  await record(db, 'push', '2 days 2 hours', { expired_410: 4 });
  await record(db, 'push', '8 days', { expired_404: 9 });
  // Retries with the same original start should not double count an event.
  await db.exec(`
    begin;
    select public.admin_record_ops_run('push', now() - interval '12 minutes', now(), '{"expired_404":1}');
    select public.admin_record_ops_run('push', now() - interval '12 minutes', now(), '{"expired_404":1}');
    commit;
  `);
  await record(db, 'crawl', '15 minutes', { board_failures: {
    school: 'ParseError', other: 'FetchError', bad_value: 'secret', 'https://device.example/secret': 'StoreError',
  } });
  await record(db, 'crawl', '2 hours', { board_failures: { school: 'FetchError' } });
  await record(db, 'crawl', '25 hours', { board_failures: { school: 'StoreError', old: 'StoreError' } });
  await record(db, 'crawl', '10 minutes', { detail_failures: { other: 2 }, recheck_failures: { deleted: 3 } });
  await asAdmin(db);
  const result = await read(db);
  const { expiry_daily: bins, ...reasons } = result.push;
  assert.deepEqual(reasons, {
    failed_24h: 1, expired_404_24h: 3, expired_410_24h: 1, expired_404_7d: 3, expired_410_7d: 5,
  });
  assert.deepEqual(bins.map(bin => bin.slice(1)), [[0, 0], [0, 0], [0, 0], [0, 0], [0, 4], [0, 0], [3, 1]]);
  assert.deepEqual(result.boards.map(b => [b.source_id, b.failures_24h, b.last_failure_kind]),
    [['school', 2, 'ParseError'], ['other', 1, 'FetchError']]);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal((await db.query("select public.admin_ops_status() -> 'push' ->> 'not_sent_24h' as value")).rows[0].value, '3');
});

test('stale sources require an active subscriber for school boards and remain admin-only', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into public.platform_sources(id, name, url, external, coop, last_success_at) values
      ('dormant-only', 'Dormant only', 'https://example.test/dormant', false, false, null),
      ('mixed', 'Mixed', 'https://example.test/mixed', false, false, now() - interval '4 hours'),
      ('unsubscribed', 'Unsubscribed', 'https://example.test/alone', false, false, null),
      ('always-on', 'Always on', 'https://example.test/always', false, false, now() - interval '5 hours'),
      ('fresh', 'Fresh', 'https://example.test/fresh', false, false, now()),
      ('external', 'External', 'https://example.test/external', true, false, null),
      ('coop', 'Co-op', 'https://example.test/coop', true, true, null);
    update public.platform_sources set on_demand = true where id in ('dormant-only', 'mixed', 'unsubscribed');
    insert into public.platform_sources(id, name, url, external, coop, last_success_at, on_demand) values
      ('just-subscribed', 'Just subscribed', 'https://example.test/new', false, false, null, true);
    insert into public.user_source_subscriptions(user_id, source_id, created_at) values
      ('${dormant}', 'dormant-only', now() - interval '2 days'), ('${dormant}', 'mixed', now() - interval '2 days'),
      ('${dormant}', 'always-on', now() - interval '2 days'),
      ('${member}', 'mixed', now() - interval '2 days'), ('${member}', 'fresh', now() - interval '2 days'),
      ('${member}', 'just-subscribed', now() - interval '3 minutes');
  `);
  const metadata = (await db.query(`select prosecdef, proconfig from pg_proc
    where oid = 'public.admin_ops_status()'::regprocedure`)).rows[0];
  assert.deepEqual(metadata, { prosecdef: true, proconfig: ['search_path=""'] });

  const statuses = () => db.query("select public.admin_ops_status() -> 'stale_sources' as value");
  await db.exec(`set role anon; set request.jwt.claim.sub = '${admin}';`);
  await assert.rejects(statuses(), { code: '42501' });
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${member}';`);
  await assert.rejects(statuses(), { code: '42501' });

  await asAdmin(db);
  await assert.rejects(db.query('select public.dormant_user_ids(21)'), { code: '42501' });
  const readSourceIds = async () => (await statuses()).rows[0].value.map(source => source.id).sort();
  // 상시 수집 게시판(always-on)은 구독자가 모두 휴면이어도 늦으면 경고한다.
  assert.deepEqual(await readSourceIds(), ['always-on', 'external', 'mixed']);

  await db.exec(`reset role; update auth.users set last_sign_in_at = now() where id = '${dormant}';`);
  await asAdmin(db);
  assert.deepEqual(await readSourceIds(), ['always-on', 'dormant-only', 'external', 'mixed']);

  // 휴면 조회가 실패해도 상태 함수 전체는 실패하지 않고 모두 활성으로 본다.
  await db.exec(`reset role;
    update auth.users set last_sign_in_at = now() - interval '22 days' where id = '${dormant}';
    alter function public.dormant_user_ids(integer) rename to dormant_user_ids_real;
    create function public.dormant_user_ids(integer) returns setof uuid language plpgsql as $$ begin raise exception 'boom'; end $$;`);
  await asAdmin(db);
  assert.deepEqual(await readSourceIds(), ['always-on', 'dormant-only', 'external', 'mixed']);

  await db.exec(`reset role;
    create or replace function public.dormant_user_ids(integer) returns setof uuid
      language plpgsql as $$ begin raise query_canceled; end $$;`);
  await asAdmin(db);
  assert.deepEqual(await readSourceIds(), ['always-on', 'dormant-only', 'external', 'mixed']);

  // 방금 구독해 첫 정기 수집 전인 게시판은 2시간이 지나도 수집되지 않았을 때만 경고한다.
  await db.exec(`reset role; drop function public.dormant_user_ids(integer);
    alter function public.dormant_user_ids_real(integer) rename to dormant_user_ids;
    update public.user_source_subscriptions set created_at = now() - interval '61 minutes' where source_id = 'just-subscribed';`);
  await asAdmin(db);
  assert.ok(!(await readSourceIds()).includes('just-subscribed'), 'the hourly crawl may not have run yet');
  await db.exec(`reset role; update public.user_source_subscriptions set created_at = now() - interval '121 minutes' where source_id = 'just-subscribed';`);
  await asAdmin(db);
  assert.ok((await readSourceIds()).includes('just-subscribed'));

  // 이미 수집하던 게시판은 다시 구독해 created_at이 새로 바뀌어도 늦으면 바로 경고한다.
  await db.exec(`reset role; update public.user_source_subscriptions set created_at = now() where source_id = 'mixed';`);
  await asAdmin(db);
  assert.ok((await readSourceIds()).includes('mixed'));
});

test('publishing shared boards sets on_demand in the publication transaction', async (t) => {
  const db = await setup(t);
  const request = '00000000-0000-0000-0000-000000000005';
  const url = 'https://school.skku.edu/board.do';
  await db.exec(`
    insert into public.shared_board_requests(id, user_id, name, url)
    values ('${request}', '${dormant}', 'Shared board', '${url}');
    set role service_role;
  `);
  const { rows: [{ id }] } = await db.query(
    "select public.publish_shared_board($1, $2, '[]') as id", [request, url],
  );
  const { rows } = await db.query(
    'select shared_board, on_demand from public.platform_sources where id = $1', [id],
  );
  assert.deepEqual(rows, [{ shared_board: true, on_demand: true }]);
  await asAdmin(db);
  const { rows: [{ stale }] } = await db.query("select public.admin_ops_status() -> 'stale_sources' as stale");
  assert.deepEqual(stale, []);
});

test('notice body and recheck failures are stored and exposed without renaming existing fields', async (t) => {
  const db = await setup(t);
  await db.query("select public.admin_record_ops_run('crawl', now() - interval '2 hours', now() - interval '1 hour', $1::jsonb)",
    [JSON.stringify({ detail_failures: { other: 2, 'Bad Slug': 5, zero: 0 }, recheck_failures: { deleted: 3 }, board_failures: {} })]);
  await db.query("select public.admin_record_ops_run('crawl', now() - interval '30 minutes', now() - interval '20 minutes', $1::jsonb)",
    [JSON.stringify({ detail_failures: { other: 1 } })]);
  await asAdmin(db);
  const result = await read(db);
  assert.deepEqual(result.notice_failures, [
    { source_id: 'deleted', detail_failures_24h: 0, recheck_failures_24h: 3 },
    { source_id: 'other', detail_failures_24h: 3, recheck_failures_24h: 0 },
  ]);
  assert.deepEqual(result.boards, []);
  assert.ok('workers' in result && 'push' in result && 'database' in result && 'ai' in result);
});

test('storage snapshots include zero and failed purges, UTC AI counters, and retention', async (t) => {
  const db = await setup(t);
  await db.exec(`
    set timezone to 'Pacific/Kiritimati';
    insert into public.user_byok_keys(user_id, ciphertext, key_hint, model, used_today, used_on)
    values ('${admin}', repeat('redaction-marker',4), '1234', 'model', 60, (now() at time zone 'UTC')::date),
           ('${member}', repeat('redaction-marker',4), '1234', 'model', 99, (now() at time zone 'UTC')::date - 1);
    insert into public.user_ai_keys(user_id, provider, ciphertext, key_hint, model, used_today, used_on)
    values ('${member}', 'groq', repeat('redaction-marker',4), '1234', 'model', 9, (now() at time zone 'UTC')::date);
    insert into public.admin_ops_ai_days values ((now() at time zone 'UTC')::date - 15, 'groq', 2, 2);
    set role service_role;
  `);
  const [[day]] = (await db.query("select (now() at time zone 'UTC')::date::text as day", [], { rowMode: 'array' })).rows;
  await limits(db, [{ day, provider: 'gemini', http_429: 2 }, { day, provider: 'groq', local_cap: 4 }]);
  await limits(db, [{ day, provider: 'gemini', http_429: 1, local_cap: 2 }]);
  await record(db, 'push', '15 days', { expired_404: 4 });

  const counts = (await db.query('select public.purge_expired_data() as value')).rows[0].value;
  assert.equal(counts.ops_run_events, 1);
  assert.equal(counts.ops_ai_days, 1);
  const zero = (await db.query('select public.purge_expired_data() as value')).rows[0].value;
  await record(db, 'crawl', '1 minute', { purge: { at: new Date().toISOString(), ok: true, counts: zero } });
  await asAdmin(db);
  let result = await read(db);
  assert.equal(result.purge.ok, true);
  assert.equal(result.purge.deleted, 0);
  assert.equal(result.database.limit_bytes, 500_000_000);
  assert.ok(result.database.bytes > 0);
  assert.ok(result.database.measured_at);
  const measured = result.database.measured_at;

  await db.exec('set role service_role');
  await record(db, 'crawl', '0 seconds', { purge: { at: new Date().toISOString(), ok: false, kind: 'StoreError',
    sqlstate: '57014', message: 'redaction-marker' } });
  await asAdmin(db);
  result = await read(db);
  assert.equal(result.purge.ok, false);
  assert.equal(result.purge.sqlstate, '57014');
  assert.equal(result.database.measured_at, measured);
  assert.equal(result.ai.day_utc, day);
  assert.deepEqual(result.ai.providers, {
    gemini: { calls_today: 60, http_429_today: 3, local_cap_blocks_today: 2, keys_at_judge_cap_today: 1 },
    groq: { calls_today: 9, http_429_today: 0, local_cap_blocks_today: 4, keys_at_judge_cap_today: 0 },
  });
  assert.equal(JSON.stringify(result).includes('redaction-marker'), false);
  await db.exec('reset role');
  assert.equal((await db.query('select count(*)::int as n from public.admin_ops_run_events')).rows[0].n, 0);
  assert.equal((await db.query('select count(*)::int as n from public.admin_ops_ai_days')).rows[0].n, 2);
});

test('a systemd failure of the same invocation overrides the worker success it already recorded', async (t) => {
  const db = await setup(t);
  const same = '0123456789abcdef0123456789abcdef';
  const other = 'fedcba9876543210fedcba9876543210';
  await db.exec('set role service_role');
  await record(db, 'push', '3 hours', { duration_ms: 5 });
  await record(db, 'push', '40 minutes', { duration_ms: 7, invocation_id: same });
  const observe = (invocation, result) => db.query(
    `select public.admin_record_server_status(jsonb_build_object('units', jsonb_build_object('push', jsonb_build_object(
      'active', 'failed', 'result', $2::text, 'invocation_id', $1::text,
      'started_at', now() - interval '41 minutes', 'finished_at', now() - interval '35 minutes'))))`,
    [invocation, result]);
  await observe(other, 'timeout');           // another run: ignored, success is kept
  await asAdmin(db);
  let push = (await read(db)).workers.push;
  assert.equal(push.last_failure, null);
  assert.ok(push.last_success_at);
  await db.exec('set role service_role');
  await observe(same, 'signal');
  await observe(same, 'signal');             // repeat observation is harmless
  await asAdmin(db);
  push = (await read(db)).workers.push;
  assert.equal(push.last_failure.kind, 'Killed');
  assert.equal(push.last_failure.stage, 'systemd');
  assert.ok(push.last_success_at);           // the earlier run's success is restored
  assert.ok(new Date(push.last_success_at) < new Date(Date.now() - 2 * 3600e3));
});

test('a systemd failure promotes a partial failure of the same invocation', async (t) => {
  const db = await setup(t);
  const same = '0123456789abcdef0123456789abcdef';
  const other = 'fedcba9876543210fedcba9876543210';
  await db.exec('set role service_role');
  await record(db, 'push', '3 hours', {});
  await record(db, 'push', '40 minutes', {
    stage: 'canvas_send', kind: 'DeliveryFailed', partial: true, invocation_id: same,
  });
  const observe = (invocation, result) => db.query(
    `select public.admin_record_server_status(jsonb_build_object('units', jsonb_build_object('push', jsonb_build_object(
      'active', 'inactive', 'result', $2::text, 'invocation_id', $1::text,
      'started_at', now() - interval '41 minutes', 'finished_at', now() - interval '35 minutes'))))`,
    [invocation, result]);
  await observe(other, 'exit-code');
  await observe(same, 'success');
  await asAdmin(db);
  const before = (await read(db)).workers.push;
  assert.equal(before.last_failure.stage, 'canvas_send');
  assert.equal(before.last_failure.partial, true);
  assert.ok(before.last_success_at);

  await db.exec('set role service_role');
  await observe(same, 'exit-code');
  await observe(same, 'exit-code');
  await asAdmin(db);
  const after = (await read(db)).workers.push;
  assert.equal(after.last_failure.stage, 'systemd');
  assert.equal(after.last_failure.kind, 'ExitCode');
  assert.equal('partial' in after.last_failure, false);
  assert.equal(after.last_success_at, before.last_success_at);
});

test('a partial worker failure keeps its marker and an unlisted stage is dropped', async (t) => {
  const db = await setup(t);
  await db.exec('set role service_role');
  await record(db, 'push', '5 minutes', { stage: 'canvas_send', kind: 'DeliveryFailed', partial: true });
  await record(db, 'crawl', '5 minutes', { stage: 'canvas_send', kind: 'DeliveryFailed' });
  await asAdmin(db);
  const { workers } = await read(db);
  assert.equal(workers.push.last_failure.partial, true);
  assert.equal(workers.push.last_failure.stage, 'canvas_send');
  assert.equal('partial' in workers.crawl.last_failure, false);
});

test('a board whose last success is later than its last failure is marked recovered', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into public.platform_sources(id, name, url, last_success_at) values
      ('healed', 'healed', 'https://example.test/a', now() - interval '10 minutes'),
      ('broken', 'broken', 'https://example.test/b', now() - interval '5 hours'),
      ('never', 'never', 'https://example.test/c', null);
  `);
  await record(db, 'crawl', '2 hours', { board_failures: { healed: 'FetchError', broken: 'FetchError', never: 'FetchError', unknown: 'FetchError' } });
  await asAdmin(db);
  const result = await read(db);
  const byId = Object.fromEntries(result.boards.map(b => [b.source_id, b.recovered]));
  assert.deepEqual(byId, { healed: true, broken: false, never: false, unknown: false });
  assert.equal(result.boards.find(b => b.source_id === 'healed').failures_24h, 1);
  await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${member}';`);
  await assert.rejects(read(db), { code: '42501' });
});

test('graduation queue separates dormant accounts from work the judge can process', async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into public.platform_sources(id, name, url, last_success_at) values ('school', 'school', 'https://example.test/', now());
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      values ('school/1','school','1','인턴 모집','https://example.test/1',current_date,now());
    insert into public.user_notice_graduation_assessments(user_id,notice_id)
      values ('${member}','school/1'), ('${dormant}','school/1');
  `);
  const queue = async () => (await db.query('select public.admin_ops_status() as value')).rows[0].value.ai;
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${member}';`);
  await assert.rejects(queue(), { code: '42501' });
  await asAdmin(db);
  let ai = await queue();
  assert.deepEqual([ai.graduation_pending, ai.graduation_dormant], [1, 1]);
  await db.exec(`reset role; update auth.users set last_sign_in_at=now() where id='${dormant}';`);
  await asAdmin(db);
  ai = await queue();
  assert.deepEqual([ai.graduation_pending, ai.graduation_dormant], [2, 0]);
});
