import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migration = '20261206010000_push_candidates_fast.sql';
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const alice = '00000000-0000-0000-0000-000000000001';
const bob = '00000000-0000-0000-0000-000000000002';
const quiet = '00000000-0000-0000-0000-000000000003';
const phone = '10000000-0000-0000-0000-000000000001';
const laptop = '10000000-0000-0000-0000-000000000002';
const bobPhone = '10000000-0000-0000-0000-000000000003';
const rpc = 'public.list_notice_push_candidates';
const waiting = 'public.notice_ai_waiting(uuid, text)';
const waitingPairs = 'public.notice_ai_waiting_pairs(uuid[], text[])';
const waitingListQuery = 'select public.my_ai_waiting_notices() as id order by id';
const limits = ['', 'NULL', '-1', '2', '20', '1000'];
const getDefinition = async (db, signature) => (await db.query(
  'select pg_get_functiondef($1::regprocedure) as definition', [signature],
)).rows[0].definition;

async function seed(db) {
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create role unprivileged;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    insert into auth.users values ('${alice}'), ('${bob}'), ('${quiet}');
  `);
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql') && name < migration).sort()) {
    await db.exec(await readFile(new URL(file, migrations), 'utf8'));
  }
  await db.exec(`
    insert into public.platform_sources(id,name,url) values ('school','학교 공지','https://www.skku.edu/notice');
    insert into public.user_source_subscriptions(user_id,source_id,created_at)
      select id,'school',now()-interval '3 days' from auth.users;
    insert into public.user_push_subscriptions(id,user_id,endpoint,p256dh,auth_secret,created_at)
      select device, owner, 'https://fcm.googleapis.com/fcm/send/' || device,
             repeat('A',87),repeat('A',22),now()-interval '3 days'
      from (values ('${phone}'::uuid,'${alice}'::uuid), ('${laptop}','${alice}'), ('${bobPhone}','${bob}'),
                   ('10000000-0000-0000-0000-000000000004','${quiet}')) d(device,owner);
    insert into public.user_byok_keys(user_id,ciphertext,key_hint,model)
      values ('${alice}',repeat('x',60),'abcd','gemini-2.5-flash');
    insert into public.user_preferences(user_id,keywords,excluded_keywords,quiet_start,quiet_end)
      values ('${alice}',array['공지'],array['마감'],null,null),
             ('${quiet}','{}','{}', ((now()-interval '1 hour') at time zone 'Asia/Seoul')::time,
                                    ((now()+interval '1 hour') at time zone 'Asia/Seoul')::time);
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,deadline,changed_at,change_kind)
      select 'school/' || id, 'school', id, name || ' 공지', 'https://www.skku.edu/notice/' || id,
             ((now()-age) at time zone 'Asia/Seoul')::date,
             now()-age, case when name='마감' then now()+interval '12 hours' end,
             case when name='waiting' then now()-interval '3 hours' end,
             case when name='waiting' then '본문' end
      from (values ('1','expired-wait',interval '25 hours'), ('2','waiting',interval '10 hours'),
                   ('3','completed',interval '9 hours'), ('4','마감',interval '8 hours'),
                   ('5','sent',interval '7 hours'), ('6','retry',interval '6 hours'),
                   ('7','recent',interval '5 hours'), ('8','deferred',interval '4 hours')) n(id,name,age);
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || i, 'school', i::text, '추가 공지 ' || i,
             'https://www.skku.edu/notice/' || i, (now() at time zone 'Asia/Seoul')::date, now()-interval '2 hours'
      from generate_series(101,210) as extra(i);
    insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model,deadline,deadline_kind)
      values ('${alice}','school/3','relevant','판정 완료','test',now()+interval '2 days','일정'),
             ('${alice}','school/5','relevant','판정 완료','test',null,null);
    insert into public.user_notification_history(user_id,subscription_id,notice_id,kind,status,updated_at,attempt_count,deferred_at)
      values ('${alice}','${phone}','school/5','new_notice','sent',now()-interval '1 hour',1,null),
             ('${bob}','${bobPhone}','school/6','new_notice','failed',now()-interval '1 hour',2,null),
             ('${bob}','${bobPhone}','school/7','new_notice','pending',now()-interval '1 minute',1,null),
             ('${bob}','${bobPhone}','school/8','new_notice','pending',now()-interval '1 hour',0,now()-interval '1 hour');
    insert into public.user_notification_history(user_id,subscription_id,notice_id,kind,status,change_marker)
      values ('${alice}','${phone}','school/2','changed','sent',now()-interval '1 day');
  `);
}

async function readCandidates(db) {
  await db.exec('set role service_role');
  try {
    const results = [];
    for (const limit of limits) {
      const { rows, fields } = await db.query(`select * from ${rpc}(${limit})`);
      results.push({ rows, fields });
    }
    return results;
  } finally {
    await db.exec('reset role');
  }
}

async function readWaitingList(db) {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${alice}'`);
  try {
    return (await db.query(waitingListQuery)).rows;
  } finally {
    await db.exec('reset role; reset request.jwt.claim.sub');
  }
}

async function medianTime(db, query, checkRows) {
  checkRows((await db.query(query)).rows);
  const durations = [];
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const { rows } = await db.query(query);
    durations.push(performance.now() - start);
    checkRows(rows);
  }
  return durations.sort((a, b) => a - b)[2];
}

test('fast push candidates', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await seed(db);
  const before = await readCandidates(db);
  const beforeWaitingList = await readWaitingList(db);
  const legacyDefinition = await getDefinition(db, `${rpc}(integer)`);
  const legacyWaiting = await getDefinition(db, waiting);
  const legacyWaitingList = await getDefinition(db, 'public.my_ai_waiting_notices()');
  const { rows: [{ definition: legacyReadyView }] } = await db.query(
    "select pg_get_viewdef('public.notice_push_ready'::regclass) as definition",
  );
  const sql = await readFile(new URL(migration, migrations), 'utf8');
  await db.exec(sql);
  await db.exec(sql);

  await t.test('keeps all columns, row order, AI waits, quiet hours, history and limits', async () => {
    const after = await readCandidates(db);
    assert.deepEqual(after, before);
    assert.deepEqual(await readWaitingList(db), beforeWaitingList);
    assert.deepEqual(after.map(({ rows }) => rows.length), [20, 20, 1, 2, 20, 100]);
    const { rows } = after.at(-1);
    const devices = (title, kind = 'new_notice') => rows
      .filter((row) => row.title === `${title} 공지` && row.kind === kind)
      .map((row) => row.subscription_id);
    assert.ok(rows.every(({ user_id }) => user_id !== quiet));
    assert.deepEqual(devices('expired-wait'), [phone, laptop, bobPhone]);
    assert.deepEqual(devices('waiting'), [bobPhone]);
    assert.deepEqual(devices('waiting', 'changed'), [phone, laptop]);
    assert.deepEqual(devices('completed'), [phone, laptop, bobPhone]);
    assert.deepEqual(devices('마감'), [phone, laptop, bobPhone]);
    assert.deepEqual(devices('sent'), [laptop, bobPhone]);
    assert.deepEqual(devices('retry'), [bobPhone]);
    assert.deepEqual(devices('recent'), []);
    assert.deepEqual(devices('deferred'), []);
    const completed = rows.find((row) => row.notice_id === 'school/3' && row.user_id === alice);
    assert.equal(completed.ai_reason, '판정 완료');
    assert.equal(completed.deadline_kind, '일정');
    assert.equal(rows.find((row) => row.notice_id === 'school/4' && row.user_id === alice).silent, true);
  });

  await t.test('keeps SECURITY DEFINER, empty search_path and service_role execution', async () => {
    const { rows } = await db.query(`
      select prosecdef, proconfig, lanname
      from pg_proc join pg_language on pg_language.oid = prolang
      where pg_proc.oid = '${rpc}(integer)'::regprocedure
    `);
    assert.deepEqual(rows, [{ prosecdef: true, proconfig: ['search_path=""'], lanname: 'sql' }]);
    for (const role of ['anon', 'authenticated', 'unprivileged']) {
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(db.query(`select * from ${rpc}(20)`), { code: '42501' });
        await assert.rejects(
          db.query('select * from public.notice_ai_waiting_pairs(array[]::uuid[], array[]::text[])'), { code: '42501' },
        );
      } finally {
        await db.exec('reset role');
      }
    }
    await db.exec('begin read only; set local role service_role');
    try {
      await assert.rejects(db.query('select * from public.notice_push_unclaimed'), { code: '42501' });
    } finally {
      await db.exec('rollback');
    }
    await db.exec('begin read only; set local role service_role');
    try {
      const { rows: candidates } = await db.query(`select * from ${rpc}(20)`);
      assert.deepEqual(candidates, before[4].rows);
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('orders tied new and changed candidates consistently across the limit', async () => {
    await db.exec('begin');
    try {
      await db.exec(`update public.platform_notices set changed_at=first_seen, change_kind='본문' where id='school/3'`);
      await db.exec('set local role service_role');
      const completed = async (limit) => (await db.query(`select * from ${rpc}($1)`, [limit])).rows
        .filter((row) => row.notice_id === 'school/3')
        .map((row) => [row.subscription_id, row.kind]);
      assert.deepEqual(await completed(4), []);
      assert.deepEqual(await completed(5), [[phone, 'changed']]);
      assert.deepEqual(await completed(6), [[phone, 'changed'], [phone, 'new_notice']]);
      assert.deepEqual(await completed(9), [
        [phone, 'changed'], [phone, 'new_notice'], [laptop, 'changed'], [laptop, 'new_notice'], [bobPhone, 'new_notice'],
      ]);
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('checks each eligible user and notice once in a batch for mixed candidates', async () => {
    await db.exec('begin');
    try {
      await db.exec(`
        alter function ${waitingPairs} rename to notice_ai_waiting_pairs_without_counter;
        create sequence public.test_wait_evaluations;
        create function public.notice_ai_waiting_pairs(p_users uuid[], p_notices text[])
        returns table (user_id uuid, notice_id text) language plpgsql stable set search_path = '' as $$
        begin
          perform nextval('public.test_wait_evaluations');
          perform set_config('push_test.pairs', cardinality(p_users)::text, true);
          return query select * from public.notice_ai_waiting_pairs_without_counter(p_users, p_notices);
        end;
        $$;
      `);
      const { rows: [{ pairs }] } = await db.query(`
        select count(distinct (c.user_id, c.notice_id))::int as pairs
        from public.notice_push_unclaimed c
        left join public.user_preferences p on p.user_id = c.user_id
        where c.kind = 'new_notice' and not public.push_quiet_now(p.quiet_start, p.quiet_end, statement_timestamp())
      `);
      const { rows } = await db.query(`select * from ${rpc}(20)`);
      const { rows: [{ calls, pairCount }] } = await db.query(`
        select case when is_called then last_value::integer else 0 end as calls,
               current_setting('push_test.pairs')::integer as "pairCount"
        from public.test_wait_evaluations
      `);
      assert.deepEqual(rows, before[4].rows);
      assert.equal(calls, 1);
      assert.equal(pairCount, pairs);
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('matches single-notice decisions at queue, age and deadline boundaries and across AI branches', async () => {
    await db.exec('begin');
    try {
      // now() is fixed throughout the transaction, including at exact boundaries.
      await db.exec(`
        insert into public.platform_sources(id,name,url,external) values
          ('queue','판정 대기열','https://www.skku.edu/queue',false),
          ('copy','단과대 공지','https://www.skku.edu/copy',false),
          ('ext','외부 공고','https://jasoseol.com/list',true);
        insert into public.user_source_subscriptions(user_id,source_id,created_at)
          values ('${alice}','queue',now()-interval '3 days'), ('${alice}','copy',now()-interval '3 days');
        insert into public.user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at)
          values ('${bob}','groq',repeat('x',60),'abcd','llama-3.1-8b-instant',now()-interval '2 days');
        insert into public.user_profiles(user_id,onboarded_at) values ('${bob}',now());
        insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,deadline,fetched_at,images)
          select 'queue/' || id, 'queue', id, title, 'https://www.skku.edu/queue/' || id,
                 (now() at time zone 'Asia/Seoul')::date, now()-age, now()+interval '2 days',
                 case when has_image then now() end,
                 case when has_image then '["https://www.skku.edu/image.png"]'::jsonb else '[]'::jsonb end
          from (values ('1','본문 수집 시간 경계',interval '6 hours',false),
                       ('2','본문 수집 대기 만료',interval '6 hours 1 second',false),
                       ('3','그림 일시 실패',interval '3 hours',true),
                       ('4','그림 영구 실패',interval '3 hours',true),
                       ('5','그림 읽기 대기 만료',interval '6 hours 1 second',true)) n(id,title,age,has_image);
        insert into public.platform_notice_images(notice_id,image_url,status,last_attempt_at) values
          ('queue/3','https://www.skku.edu/image.png','failed',now()),
          ('queue/4','https://www.skku.edu/image.png','failed','9999-12-31T23:59:59Z'),
          ('queue/5','https://www.skku.edu/image.png','pending',now());
        insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,deadline,fetched_at,body)
          select source || '/' || id, source, id, title, 'https://www.skku.edu/' || source || '/' || id,
                 ((now()-age) at time zone 'Asia/Seoul')::date, now()-age, now()+deadline,
                 case when id <> '309' then now() end, body
          from (values
            ('school','301','첫 확인 24시간 경계',interval '24 hours',null::interval,null::text),
            ('school','302','첫 확인 24시간 경과',interval '24 hours 1 second',null,null),
            ('school','303','마감까지 정확히 24시간',interval '5 hours',interval '24 hours',null),
            ('school','304','마감까지 24시간 미만',interval '5 hours',interval '24 hours -1 second',null),
            ('school','305','동계 장학금 신청 안내',interval '6 hours',null,repeat('신청 기간과 제출 서류를 확인하세요. ',4)),
            ('copy','305','동계 장학금 신청 안내',interval '5 hours',null,repeat('신청 기간과 제출 서류를 확인하세요. ',4)),
            ('school','306','Global University Exchange Application',interval '5 hours',null,null),
            ('school','307','Campus Library Opening Hours and Services',interval '5 hours',null,null),
            ('school','308','Study Abroad Information Guide',interval '5 hours',null,null),
            ('school','309','Student Housing Application Guide',interval '5 hours',null,null),
            ('ext','1','신입 마케팅 공고',interval '5 hours',null,null),
            ('ext','2','백엔드 인턴 모집',interval '5 hours',null,null),
            ('ext','3','데이터 분석 공고',interval '5 hours',null,null)
          ) n(source,id,title,age,deadline,body);
        insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model)
          select '${alice}'::uuid,'school/' || i,'relevant','판정 완료','test' from generate_series(306,309) i
          union all select '${bob}','ext/2','relevant','판정 완료','test'
          union all select '${bob}','ext/3','relevant','판정 완료','test';
        insert into public.user_notice_translations(user_id,notice_id,attempts,title,model) values
          ('${alice}','school/306',1,null,'test'),
          ('${alice}','school/307',2,null,'test'),
          ('${alice}','school/308',0,'번역 완료','test');
        insert into public.user_notice_graduation_assessments(user_id,notice_id,status,ai_status,assessed_at) values
          ('${bob}','ext/3','READY','limit',now()),
          ('${bob}','school/306','READY','unavailable',now()),
          ('${quiet}','ext/2','PENDING',null,null),
          ('${quiet}','ext/3','PENDING',null,now());
        set local role service_role;
      `);
      const { rows: queued } = await db.query(`
        select notice_id from public.list_byok_pending_school($1)
        where notice_id like 'queue/%' order by notice_id
      `, [alice]);
      assert.deepEqual(queued.map(({ notice_id }) => notice_id), ['queue/2', 'queue/4', 'queue/5']);

      const cases = [
        [alice, 'queue/1', true],  // Still waiting for the body at six hours.
        [alice, 'queue/2', true],  // Queued for judgment, still waiting for the result.
        [alice, 'queue/3', true],
        [alice, 'queue/4', true],  // Permanent OCR failure lets judgment start.
        [alice, 'queue/5', true],
        [bob, 'queue/2', false],   // Groq-only users do not wait for school judgments.
        [alice, 'school/301', true],
        [alice, 'school/302', false],
        [alice, 'school/303', true],
        [alice, 'school/304', false],
        [alice, 'school/305', true],
        [alice, 'copy/305', false],
        [bob, 'ext/1', true],      // Groq is sufficient for external judgment.
        [quiet, 'ext/1', false],
        [bob, 'ext/2', true],      // Judgment complete, graduation request not yet created.
        [bob, 'ext/3', true],      // Graduation assessment needs an AI retry after hitting a limit.
        [bob, 'school/306', true], // Graduation assessment needs an AI retry after an outage.
        [quiet, 'ext/2', true],    // First graduation request pending even without an AI key.
        [quiet, 'ext/3', false],   // Previously assessed request pending again.
        [alice, 'school/306', true],
        [alice, 'school/307', false],
        [alice, 'school/308', false],
        [alice, 'school/309', false],
        [alice, 'school/999', false],
      ];
      const { rows } = await db.query(`
        with input as (
          select user_id, notice_id, ordinality from unnest($1::uuid[], $2::text[]) with ordinality
            as pair(user_id, notice_id, ordinality)
        ), batch as materialized (
          select * from public.notice_ai_waiting_pairs($1, $2)
        )
        select public.notice_ai_waiting(i.user_id,i.notice_id) as single,
               batch.notice_id is not null as paired
        from input i left join batch using (user_id, notice_id)
        order by i.ordinality
      `, [cases.map(([user]) => user), cases.map(([, notice]) => notice)]);
      assert.equal(rows.length, cases.length);
      for (const [i, [user, notice, expected]] of cases.entries()) {
        assert.deepEqual(rows[i], { single: expected, paired: expected }, `${notice} for ${user}`);
      }
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('push and authenticated waiting-list RPC latency with 4,000 extra notices', async (t) => {
    await db.exec(`
      -- Isolate candidate filtering from the cost of building notice_push_eligible.
      create or replace view public.notice_push_eligible as
      select '${phone}'::uuid subscription_id, '${alice}'::uuid user_id,
             ''::text endpoint, ''::text p256dh, ''::text auth_secret, 'school/' || i as notice_id,
             ''::text title, ''::text url, false silent, 'new_notice'::text kind, 'epoch'::timestamptz change_marker,
             null::text change_kind, ''::text source_name, null::timestamptz deadline, '{}'::text[] matched_words,
             null::text ai_reason, null::text deadline_kind, now() candidate_at
      from generate_series(1001, 5000) as fixture(i);
      insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || i, 'school', i::text, '대기 공지 ' || i, 'https://www.skku.edu/notice/' || i,
             (now() at time zone 'Asia/Seoul')::date, now()-interval '5 hours'
      from generate_series(1001, 5000) as fixture(i);
    `);
    const beforeMigration = async (run, waitingDefinition = legacyWaiting) => {
      await db.exec('begin');
      try {
        await db.exec(`create or replace view public.notice_push_ready as ${legacyReadyView}`);
        await db.exec(legacyDefinition);
        await db.exec(waitingDefinition);
        return await run();
      } finally {
        await db.exec('rollback');
      }
    };
    const timePush = async () => {
      await db.exec('set role service_role');
      try {
        return await medianTime(db, `select * from ${rpc}(1)`, (rows) => assert.deepEqual(rows, []));
      } finally {
        await db.exec('reset role');
      }
    };
    const expectedWaiting = beforeWaitingList.map(({ id }) => id).concat(
      Array.from({ length: 4000 }, (_, i) => `school/${i + 1001}`),
    ).sort();
    const timeList = async () => {
      await db.exec(`set role authenticated; set request.jwt.claim.sub = '${alice}'`);
      try {
        return await medianTime(db, waitingListQuery, (rows) => {
          assert.deepEqual(rows.map(({ id }) => id), expectedWaiting);
        });
      } finally {
        await db.exec('reset role; reset request.jwt.claim.sub');
      }
    };
    const report = (label, beforeMs, afterMs) => {
      t.diagnostic(`${label}, median of 5: ${beforeMs.toFixed(1)} ms before, ${afterMs.toFixed(1)} ms after`);
    };
    const pushBefore = await beforeMigration(timePush);
    const pushAfter = await timePush();
    report('list_notice_push_candidates (4,000 pairs)', pushBefore, pushAfter);
    assert.ok(pushAfter < pushBefore, 'push candidate filtering should be faster');

    const listBefore = await beforeMigration(timeList);
    const listAfter = await timeList();
    report(`my_ai_waiting_notices (${expectedWaiting.length} waiting)`, listBefore, listAfter);
    // Allow timing noise while catching the per-notice cost of calling the batch rule.
    assert.ok(listAfter <= listBefore * 2, 'authenticated waiting list should keep its latency');
    assert.equal(await getDefinition(db, waiting), legacyWaiting);
    assert.equal(await getDefinition(db, 'public.my_ai_waiting_notices()'), legacyWaitingList);

    // The mocked rule removes all AI work. Allow a few milliseconds for sorting and building the batch.
    const constantBefore = await beforeMigration(timePush, `
      create or replace function public.notice_ai_waiting(p_user uuid, p_notice text) returns boolean
      language sql stable cost 500 set search_path = '' as $$ select true $$;
    `);
    await db.exec(`
      create or replace function public.notice_ai_waiting_pairs(p_users uuid[], p_notices text[])
      returns table (user_id uuid, notice_id text) language sql stable set search_path = '' as $$
        select * from unnest(p_users, p_notices)
      $$;
    `);
    const constantAfter = await timePush();
    report('list_notice_push_candidates (constant waiting rule)', constantBefore, constantAfter);
    // CI runners are 3-4x slower than a laptop, so a fixed 25 ms bound failed on noise (64.7 -> 110.9 ms in CI, 17 -> 23 ms locally).
    // A per-notice cost would add hundreds of ms (see the 4,000-pair case), so allow up to double or +25 ms, whichever is larger.
    assert.ok(constantAfter <= Math.max(constantBefore * 2, constantBefore + 25), 'batch overhead should stay small');
  });
});
