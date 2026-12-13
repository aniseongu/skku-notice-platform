import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const [admin, member, reporter, question, team] = Array.from(
  { length: 5 }, (_, index) => `00000000-0000-0000-0000-00000000000${index + 1}`,
);
const migration = (file) => readFile(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8');

async function setup(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(
      id uuid primary key, email varchar, raw_user_meta_data jsonb default '{}',
      created_at timestamptz default now(), last_sign_in_at timestamptz, deleted_at timestamptz
    );
    create table auth.sessions(
      id uuid primary key default gen_random_uuid(), user_id uuid,
      created_at timestamptz default now(), updated_at timestamptz, refreshed_at timestamp
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    insert into auth.users(id, email, raw_user_meta_data, last_sign_in_at) values
      ('${admin}', 'admin@example.com', '{"full_name":"관리자"}', null),
      ('${member}', 'member@example.com', '{"full_name":"홍길동"}', now() - interval '5 days'),
      ('${reporter}', 'reporter@example.com', '{}', now() - interval '2 days');
    insert into auth.sessions(user_id, created_at, updated_at, refreshed_at) values
      ('${member}', now() - interval '3 days', now() - interval '3 days', (now() at time zone 'UTC') - interval '1 hour');
  `);
  for (const file of [
    '20261107030000_public_notices.sql',
    '20261119100000_team_recruit.sql',
    '20261121100000_questions_experiences.sql',
    '20261123110000_moderation_rpc.sql',
  ]) await db.exec(await migration(file));
  // 관리자 함수가 읽기만 하는 사용자 표는 필요한 열만 둔다.
  await db.exec(`
    create table public.user_profiles(user_id uuid primary key, programs jsonb, onboarded_at timestamptz);
    create table public.user_push_subscriptions(id uuid primary key default gen_random_uuid(), user_id uuid);
    create table public.user_ai_keys(user_id uuid, provider text, disabled_at timestamptz);
    create table public.user_byok_keys(user_id uuid primary key, ciphertext text, key_hint text, disabled_at timestamptz, error_at timestamptz);
    create table public.user_source_subscriptions(user_id uuid, source_id text);
    create table public.user_notice_states(user_id uuid, notice_id text, is_saved boolean);
    create table public.shared_board_requests(id uuid primary key default gen_random_uuid(), user_id uuid,
      name text, url text, status text, source_id text, created_at timestamptz default now(), processed_at timestamptz);
    create table public.user_feedback(id uuid primary key default gen_random_uuid(), user_id uuid, kind text,
      body text, reply_email text, created_at timestamptz default now());
  `);
  await db.exec(`
    alter table public.user_ai_keys add column error_at timestamptz;
    alter table platform_sources add column if not exists external boolean not null default false;
    alter table platform_sources add column if not exists coop boolean not null default false;
    create table if not exists public.platform_notice_images(notice_id text, image_url text, status text, last_attempt_at timestamptz);
    create table if not exists public.platform_ocr_cache(content_sha256 text, processed_at timestamptz not null default now());
    create table if not exists public.user_notice_judgments(user_id uuid, notice_id text, created_at timestamptz default now());
    create table if not exists public.user_notice_graduation_assessments(user_id uuid, notice_id text, status text);
    create table if not exists public.user_notification_history(id bigserial, user_id uuid, status text, updated_at timestamptz default now());
  `);
  await db.exec(await migration('20261205120000_admin_console.sql'));
  await db.exec(await migration('20261205130000_admin_ops_status.sql'));
  await db.exec(await migration('20261205140000_admin_live_samples.sql'));
  await db.exec(await migration('20261205150000_admin_keys_ocr_detail.sql'));
  await db.exec(await migration('20261213100000_admin_ocr_processed_count.sql'));
  await db.exec(await migration('20261213110000_admin_traffic.sql'));
  await db.exec(`
    insert into public.admin_users(user_id) values ('${admin}');
    insert into public.user_profiles values ('${member}', '[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]', now());
    insert into public.user_push_subscriptions(user_id) values ('${member}'), ('${member}');
    insert into public.user_ai_keys values ('${member}', 'groq', null);
    insert into public.user_byok_keys values ('${reporter}', 'cipher-secret', 'AIza...xyz', null, now());
    insert into public.user_source_subscriptions values ('${member}', 'school');
    insert into public.user_notice_states values ('${member}', 'school/1', true), ('${member}', 'school/2', false);
    insert into public.shared_board_requests(user_id, name, url, status) values ('${member}', '학과', 'https://www.skku.edu/a', 'pending');
    insert into public.user_feedback(user_id, kind, body) values ('${member}', 'bug', '알림이 안 와요');
    insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      values ('school/1','school','1','공고','https://www.skku.edu/1',now(),now());
    insert into qe_posts(id,kind,user_id,question_notice_id,parent_id,body)
      values ('${question}','question','${member}','school/1',null,'질문');
    insert into team_posts(id,owner_id,notice_id,notice_title,role,capacity,intro,closes_at)
      values ('${team}','${member}','school/1','공고','개발',2,'소개',now() + interval '1 day');
    insert into qe_reports(post_id, reporter_id) values ('${question}', '${reporter}');
  `);
  return db;
}

const as = async (db, role, sub) => {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub ?? '']);
  await db.exec(`set role ${role}`);
};

const CALLS = [
  ['select public.admin_overview()', []],
  ["select * from public.admin_list_users('', 50, 0)", []],
  ['select * from public.admin_list_reports()', []],
  ['select * from public.admin_list_board_requests()', []],
  ['select * from public.admin_list_feedback()', []],
  ['select public.admin_set_hidden($1, $2, $3)', ['question', question, true]],
  ['select public.admin_ops_status()', []],
];

test('admin functions refuse anonymous and ordinary accounts and keep admin_users closed', async (t) => {
  const db = await setup(t);
  for (const [sql, params] of CALLS) {
    await as(db, 'anon');
    await assert.rejects(db.query(sql, params), { code: '42501' }, `anon: ${sql}`);
    await as(db, 'authenticated', member);
    await assert.rejects(db.query(sql, params), { code: '42501' }, `member: ${sql}`);
  }
  await as(db, 'authenticated', member);
  assert.equal((await db.query('select public.is_admin() as v')).rows[0].v, false);
  await assert.rejects(db.query('select * from public.admin_users'), { code: '42501' });
  await assert.rejects(db.query(`insert into public.admin_users values ('${member}')`), { code: '42501' });
  await assert.rejects(db.query('select public.admin_require()'), { code: '42501' });
  await assert.rejects(db.query('select * from public.admin_activity()'), { code: '42501' });
  await assert.rejects(db.query('select * from public.admin_server_snapshots'), { code: '42501' });
  await as(db, 'anon');
  await assert.rejects(db.query('select public.is_admin()'), { code: '42501' });
  await db.exec('reset role');
  assert.equal((await db.query('select hidden_at from qe_posts where id = $1', [question])).rows[0].hidden_at, null);

  const { rows } = await db.query(`
    select p.proname, p.prosecdef, p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and (p.proname like 'admin\\_%' or p.proname = 'is_admin')
  `);
  assert.equal(rows.length, 18);
  for (const row of rows) assert.deepEqual([row.prosecdef, row.proconfig], [true, ['search_path=""']], row.proname);
});

test('admin sees counts, users, reports, requests and feedback and can hide a post', async (t) => {
  const db = await setup(t);
  await as(db, 'authenticated', admin);
  assert.equal((await db.query('select public.is_admin() as v')).rows[0].v, true);

  const overview = (await db.query('select public.admin_overview() as v')).rows[0].v;
  assert.equal(overview.users_total, 3);
  assert.equal(overview.active_1d, 1);
  assert.equal(overview.active_7d, 2, 'last sign-in counts when the session is gone');
  assert.equal(overview.push_devices, 2);
  assert.equal(overview.push_users, 1);
  assert.equal(overview.ai_key_users, 2, 'Gemini legacy keys are counted');
  assert.equal(overview.reported_posts, 1);
  assert.equal(overview.board_requests_open, 1);
  assert.equal(overview.feedback_7d, 1);

  const users = (await db.query("select * from public.admin_list_users('', 50, 0)")).rows;
  assert.equal(users.length, 3);
  assert.deepEqual(users.map((u) => u.user_id), [member, reporter, admin], 'most recently active first');
  assert.deepEqual(
    [users[0].department, users[0].subscriptions, users[0].devices, users[0].saved, users[0].has_ai_key, users[0].onboarded, Number(users[0].total)],
    ['소프트웨어학과', 1, 2, 1, true, true, 3],
  );
  assert.ok(users[0].last_active_at > new Date(Date.now() - 2 * 3600_000));
  assert.deepEqual([users[0].ai_providers, users[0].ai_key_error], [['groq'], false]);
  assert.deepEqual([users[1].ai_providers, users[1].ai_key_error, users[1].has_ai_key], [['gemini'], true, true], 'legacy Gemini table counts');
  assert.deepEqual(users[2].ai_providers, []);
  assert.equal(JSON.stringify(users).includes('cipher-secret') || JSON.stringify(users).includes('AIza'), false, 'no key material');
  assert.equal(Object.keys(users[0]).some((key) => /cipher|hint|secret/.test(key)), false, 'no key material');
  const found = (await db.query("select email, total from public.admin_list_users('홍길', 50, 0)")).rows;
  assert.deepEqual(found.map((r) => [r.email, Number(r.total)]), [['member@example.com', 1]]);
  assert.equal((await db.query("select * from public.admin_list_users('', 1, 1)")).rows.length, 1);
  assert.equal((await db.query("select * from public.admin_list_users('', 1000, -5)")).rows.length, 3);

  const reports = (await db.query('select * from public.admin_list_reports()')).rows;
  assert.deepEqual(reports.map((r) => [r.kind, r.post_id, r.reports, r.notice_title]), [['question', question, 1, '공고']]);

  await db.query('select public.admin_set_hidden($1, $2, $3)', ['question', question, true]);
  assert.ok((await db.query('select hidden_at from public.admin_list_reports()')).rows[0].hidden_at);
  await db.query('select public.admin_set_hidden($1, $2, $3)', ['question', question, false]);
  assert.equal((await db.query('select count(*)::int as n from public.admin_list_reports()')).rows[0].n, 0, 'unhide clears reports');
  await assert.rejects(db.query('select public.admin_set_hidden($1, $2, $3)', ['team', question, true]), { code: 'P0001' });

  const requests = (await db.query('select name, requester_email from public.admin_list_board_requests()')).rows;
  assert.deepEqual(requests, [{ name: '학과', requester_email: 'member@example.com' }]);
  await db.exec(`
    reset role;
    set role service_role;
    select public.admin_record_server_status('{"memory_kb":{"total":1000,"available":250,"swap_total":100,"swap_free":50},"load":[0.5,0.4,0.3]}');
    select public.admin_record_server_sample(75, 50, 0.5);
    reset role;
    insert into public.platform_notice_images values ('school/1', 'https://www.skku.edu/a.png', 'pending', now());
    insert into public.platform_notice_images values ('school/1', 'https://www.skku.edu/b.png', 'failed', '9999-12-31');
    insert into public.platform_ocr_cache(content_sha256) values ('a'), ('b');
    insert into public.platform_ocr_cache(content_sha256, processed_at) values ('c', now() - interval '3 days');
    insert into public.user_notice_judgments(user_id, notice_id) values ('${member}', 'school/1');
    insert into public.user_notification_history(user_id, status) values ('${member}', 'sent');
  `);
  await as(db, 'authenticated', admin);
  const ops = (await db.query('select public.admin_ops_status() as v')).rows[0].v;
  assert.equal(ops.server.snapshot.memory_kb.total, 1000);
  assert.deepEqual([ops.ocr.failed_permanent, ops.ocr.failed_retry, ops.ocr.image_only_7d], [1, 0, 1]);
  assert.deepEqual([ops.ocr.pending, ops.ocr.tried_1h, ops.ai.judged_1h, ops.ai.keys_active, ops.push.sent_24h, ops.notices.new_24h],
    [1, 1, 1, 2, 1, 1]);
  assert.deepEqual(ops.stale_sources.map((s) => s.id), ['school'], 'subscribed source never collected');
  const series = (await db.query('select public.admin_ops_timeseries(6) as v')).rows[0].v;
  assert.equal(series.hours, 6);
  assert.equal(series.server.length, 1);
  assert.deepEqual(series.server[0].slice(1), [75, 50, 0.5]);
  assert.equal(series.hourly.length, 24, 'last 24 hours, one bucket per hour');
  assert.deepEqual(series.hourly.at(-1).slice(1), [1, 2, 1, 1, 0], 'judged, newly read ocr (not re-check attempts), push, new notices, re-checks (attempts - new reads, floored at 0)');
  assert.equal((await db.query('select public.admin_ops_timeseries(1000) as v')).rows[0].v.hours, 72);
  await assert.rejects(db.query("select public.admin_record_server_status('{}')"), { code: '42501' });
  await assert.rejects(db.query('select public.admin_record_server_sample(1, 1, 1)'), { code: '42501' });
  const recent = (await db.query("select public.admin_server_recent(now() - interval '1 minute') as v")).rows[0].v;
  assert.deepEqual(recent.map((p) => p.slice(1)), [[75, 50, 0.5]]);
  assert.deepEqual((await db.query("select public.admin_server_recent(now() + interval '1 minute') as v")).rows[0].v, []);
  await db.exec('reset role; set role service_role');
  for (const bad of ['101, 0, 0', '-1, 0, 0', '50, 120, 0', '50, 0, -1', 'null, 0, 0']) {
    await assert.rejects(db.query(`select public.admin_record_server_sample(${bad})`), { code: '22023' }, bad);
  }
  await db.query('select public.admin_record_server_sample(10, null, 0.1)');
  // 3일 넘은 점은 다음 기록 때 지워지고, 샘플러 점이 있으면 1분 워커는 이력을 더하지 않는다.
  await db.exec(`reset role; insert into public.admin_server_history values (now() - interval '4 days', 1, 1, 1), (now() - interval '2 days', 2, 2, 2)`);
  await db.exec('set role service_role');
  await db.query('select public.admin_record_server_sample(11, 1, 0.2)');
  const kept = (await db.query("select count(*)::int as n, min(collected_at) > now() - interval '3 days' as fresh from public.admin_server_history")).rows[0];
  assert.equal(kept.fresh, true, 'points older than 3 days are trimmed');
  await db.query(`select public.admin_record_server_status('{"memory_kb":{"total":1000,"available":900}}')`);
  assert.equal((await db.query('select count(*)::int as n from public.admin_server_history')).rows[0].n, kept.n, 'no extra point while samples are fresh');
  await as(db, 'authenticated', admin);
  await as(db, 'authenticated', member);
  await assert.rejects(db.query('select public.admin_ops_timeseries(6)'), { code: '42501' });
  await assert.rejects(db.query('select public.admin_server_recent(null)'), { code: '42501' });
  await assert.rejects(db.query('select * from public.admin_server_history'), { code: '42501' });
  await as(db, 'authenticated', admin);
  const feedback = (await db.query('select body, user_email from public.admin_list_feedback()')).rows;
  assert.deepEqual(feedback, [{ body: '알림이 안 와요', user_email: 'member@example.com' }]);
  // 방문·검색: 서버 워커(service_role)만 쓰고, 관리자만 읽는다.
  await db.exec('reset role; set role service_role');
  await db.query(`select public.admin_record_traffic('web_hourly', '{"rows":[[1797069600,2,3]]}')`);
  await db.query(`select public.admin_record_traffic('web_hourly', '{"rows":[[1797073200,5,12]]}')`);
  await db.query(`select public.admin_record_traffic('search_queries', '{"rows":[["성균관대 공지",2,30]]}')`);
  for (const bad of [`'nope', '{}'`, `'web_hourly', '[]'`, `'web_hourly', null`]) {
    await assert.rejects(db.query(`select public.admin_record_traffic(${bad})`), { code: '22023' }, bad);
  }
  await as(db, 'authenticated', admin);
  const traffic = (await db.query('select public.admin_traffic() as v')).rows[0].v;
  assert.deepEqual(Object.keys(traffic).sort(), ['search_queries', 'web_hourly']);
  assert.deepEqual(traffic.web_hourly.data.rows, [[1797073200, 5, 12]], 'second write replaces the first');
  await as(db, 'authenticated', member);
  await assert.rejects(db.query('select public.admin_traffic()'), { code: '42501' });
  await assert.rejects(db.query("select public.admin_record_traffic('web_hourly', '{}')"), { code: '42501' });
  await assert.rejects(db.query('select * from public.admin_traffic'), { code: '42501' });
});
