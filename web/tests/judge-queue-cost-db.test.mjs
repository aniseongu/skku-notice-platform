// 20261223600000_judge_queue_cost.sql: 옛 함수와 새 함수를 같은 DB에 두고, 무작위로 흔든 자료에서
// 결과와 바뀐 행이 완전히 같은지, 읽는 버퍼가 줄었는지, 새 변화를 빠뜨리지 않는지 본다.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildFixture, migration, migrationsDir, uid } from './db-cost-fixture.mjs';

const target = '20261223600000_judge_queue_cost.sql';
const privateTarget = '20261226150000_judge_queue_private.sql';
const names = ['reuse_duplicate_ai', 'enqueue_graduation_assessments', 'requeue_graduation_after_summary'];
const tables = ['user_notice_judgments', 'user_notice_translations', 'user_notice_graduation_assessments'];

const perturb = (seed) => `
  select setseed(${seed / 100});
  -- 시각은 마이크로초까지 달라 정렬 동점이 없다.
  update public.user_notice_graduation_assessments set assessed_at = now() - random() * interval '20 days',
    ai_status = (array['used','no_key','unavailable','limit'])[1 + floor(random() * 4)::int],
    ruleset_version = (array['v','cse-r4','cse-r5'])[1 + floor(random() * 3)::int],
    status = case when random() < 0.02 then 'PENDING' else 'READY' end;
  delete from public.user_notice_graduation_assessments where random() < 0.15;
  delete from public.user_notice_judgments where random() < 0.2;
  update public.user_notice_judgments set created_at = now() - random() * interval '25 days',
    summary = case when random() < 0.5 then '요약' end;
  delete from public.user_notice_translations where random() < 0.3;
  delete from public.user_notice_summaries;
  insert into public.user_notice_summaries(user_id, notice_id, summary, model, created_at)
    select user_id, notice_id, '요약', 'm', now() - random() * interval '25 days'
    from public.user_notice_graduation_assessments where random() < 0.02;
  update public.platform_ocr_cache set processed_at = now() - random() * interval '60 days';
  update public.platform_notice_images set status = case when random() < 0.1 then 'failed' else 'ready' end;
  update public.user_profiles set updated_at = now() - random() * interval '30 days',
    onboarded_at = case when random() < 0.85 then now() - interval '30 days' end;
  update public.user_byok_keys set used_today = floor(random() * 60)::int,
    used_on = current_date - floor(random() * 2)::int, disabled_at = case when random() < 0.25 then now() end;
  update public.user_ai_keys set disabled_at = case when random() < 0.3 then now() end;
  insert into public.user_ai_keys(user_id, provider, ciphertext, key_hint, model)
    select id, 'groq', repeat('x', 60), 'abcd', 'openai/gpt-oss-120b' from auth.users where random() < 0.3
    on conflict do nothing;
  update public.platform_notices set first_seen = now() - random() * interval '40 days',
    deadline = case when random() < 0.3 then now() + (random() * 40 - 15) * interval '1 day' end;
  delete from public.user_source_subscriptions where random() < 0.2;
`;

async function build({ withPrivate = false } = {}) {
  const db = await buildFixture();
  const files = (await readdir(migrationsDir))
    .filter((n) => n.endsWith('.sql') && n >= migration && n < target).sort();
  for (const file of files) await db.exec(await readFile(new URL(file, migrationsDir), 'utf8'));
  // 동아리 사본과 졸업요건 행 크기(운영 행은 약 1.5KB)를 섞는다.
  await db.exec(`
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body,dup_key)
      select 'club-campus/9' || n.article_no, 'club-campus', '9' || n.article_no, n.title, 'https://forms.gle/x' || n.article_no,
        n.posted_on, n.first_seen + case when n.article_no::int % 2 = 0 then interval '-2 hours' else interval '2 hours' end,
        now(), '모집', n.dup_key
      from public.platform_notices n where n.article_no::int % 23 = 0 and n.dup_key is not null;
    update public.user_notice_graduation_assessments set facts = jsonb_build_object('evidence', repeat('근거 문장 ', 90));
  `);
  for (const name of names) {
    await db.exec(`do $$ declare def text; begin
      select pg_get_functiondef(p.oid) into def from pg_proc p
        where p.proname = '${name}' and p.pronamespace = 'public'::regnamespace and p.pronargs = 2;
      execute replace(def, 'public.${name}(', 'public.${name}_old(');
    end $$;`);
  }
  const sql = await readFile(new URL(target, migrationsDir), 'utf8');
  await db.exec(sql);
  await db.exec(sql); // 멱등
  if (withPrivate) {
    // 그 뒤 migration을 번호 순서대로(비공개 본문 20261226100000 → 대기열 20261226150000 → 열 권한 회수) 적용한다.
    for (const file of (await readdir(migrationsDir)).filter((n) => n.endsWith('.sql') && n > target).sort()) {
      await db.exec(await readFile(new URL(file, migrationsDir), 'utf8'));
    }
    await db.exec(await readFile(new URL(privateTarget, migrationsDir), 'utf8')); // 멱등
  }
  return db;
}

async function effects(db, call) {
  await db.exec('savepoint s; set local role service_role');
  const result = (await db.query(call)).rows[0].n;
  await db.exec('reset role');
  const state = {};
  for (const table of tables) {
    // 판정·졸업요건의 updated_at은 쓸 때의 clock_timestamp()라 비교에서 뺀다(번역은 원본 값을 복사하므로 둔다).
    const row = table === 'user_notice_translations' ? 'to_jsonb(t)' : "to_jsonb(t) - 'updated_at'";
    state[table] = (await db.query(`select md5(coalesce(string_agg((${row})::text, E'\\n' order by user_id, notice_id), '')) as h,
      count(*)::int as c, count(*) filter (where to_jsonb(t)->>'status' = 'PENDING')::int as p from public.${table} t`)).rows[0];
  }
  await db.exec('rollback to savepoint s');
  return { result, state };
}

async function buffers(db, call) {
  await db.exec('begin; set local role service_role');
  try {
    const plan = (await db.query(`explain (analyze, buffers, format json) ${call}`)).rows[0]['QUERY PLAN'][0].Plan;
    return { hit: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], temp: plan['Temp Written Blocks'],
      ms: Math.round(plan['Actual Total Time']) };
  } finally {
    await db.exec('rollback');
  }
}

const users = (ids) => `array[${ids.map((n) => `'${uid(n)}'`).join(',')}]::uuid[]`;
const dormantSets = [users([2, 14]), 'array[]::uuid[]', users([1, 3, 6, 9, 12])];

async function randomized(t, db, seeds) {
  const seen = { reuse: 0, enqueue: 0, after: 0 };
  for (let seed = 1; seed <= seeds; seed += 1) {
    await db.exec('begin');
    try {
    await db.exec(perturb(seed));
    await db.exec('analyze');
    const dormant = dormantSets[seed % 3];
    for (const [key, name, limit] of [
      ['reuse', names[0], 1000000], ['enqueue', names[1], 1000000], ['enqueue', names[1], 0],
      ['after', names[2], 3], ['after', names[2], 1000000],
    ]) {
      const before = await effects(db, `select public.${name}_old(${limit}, ${dormant}) as n`);
      const after = await effects(db, `select public.${name}(${limit}, ${dormant}) as n`);
      assert.deepEqual(after, before, `seed ${seed} ${name} ${limit}`);
      seen[key] += before.result;
    }
    } finally {
      await db.exec('rollback');
    }
  }
  t.diagnostic(`rows touched ${JSON.stringify(seen)}`);
  assert.ok(seen.reuse > 0 && seen.enqueue > 100 && seen.after > 100, 'every function did real work');
}

async function idleBuffers(t, db) {
  await db.exec(`
    update public.user_profiles set updated_at = now() - interval '90 days';
    update public.user_notice_graduation_assessments set assessed_at = now(), ai_status = 'used', status = 'READY';
    update public.platform_ocr_cache set processed_at = now() - interval '90 days';
    set work_mem = '2MB';
  `);
  // 남은 대기열과 사본 복사를 먼저 비운다.
  await db.query(`select public.reuse_duplicate_ai(1000000, '{}'), public.enqueue_graduation_assessments(1000000, '{}')`);
  await db.exec(`update public.user_notice_graduation_assessments set assessed_at = now(), status = 'READY', ai_status = 'used'`);
  await db.exec('vacuum analyze');
  const measured = {};
  for (const [name, limit] of [[names[0], 200], [names[1], 8], [names[2], 3]]) {
    const before = await buffers(db, `select public.${name}_old(${limit}, ${dormantSets[0]})`);
    const after = await buffers(db, `select public.${name}(${limit}, ${dormantSets[0]})`);
    measured[name] = { before, after };
    t.diagnostic(`${name} ${JSON.stringify(measured[name])}`);
  }
  // PGlite는 옛 requeue_after도 해시 조인을 골라 운영(판정마다 색인 조회)과 달리 차이가 없다. 늘지만 않는지 본다.
  return measured;
}

test('judge queue cost: same results, fewer buffers', { timeout: 900_000 }, async (t) => {
  const db = await build();
  t.after(() => db.close());
  let measured;
  await t.test('nothing to do: reads far less', async () => {
    measured = await idleBuffers(t, db);
    assert.ok(measured[names[0]].after.hit < measured[names[0]].before.hit * 0.8);
    assert.ok(measured[names[1]].after.hit < measured[names[1]].before.hit * 0.4);
    assert.ok(measured[names[2]].after.hit <= measured[names[2]].before.hit);
  });

  await t.test('randomized data: identical results and rows', () => randomized(t, db, 6));

  await t.test('new notice, judgment, summary, key and profile change are picked up', async () => {
    const run = async (name, limit) => (await db.query(`select public.${name}(${limit}, '{}') as n`)).rows[0].n;
    const pending = async (where) => (await db.query(`select count(*)::int as c
      from public.user_notice_graduation_assessments where status = 'PENDING' and ${where}`)).rows[0].c;
    await db.exec('begin');
    try {
      assert.equal(await run(names[1], 1000000), 0);
      assert.equal(await run(names[2], 3), 0);
      await db.exec(`insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body)
        values ('s80/999999', 's80', '999999', '[인턴] 새 모집', 'https://x.example/new', current_date, now(), now(), 'b')`);
      assert.ok(await run(names[1], 1000000) > 0);
      assert.ok(await pending(`notice_id = 's80/999999'`) > 0);
      await db.exec(`update public.user_notice_graduation_assessments set status = 'READY', ai_status = 'used',
        assessed_at = now() - interval '2 hours'`);
      // 위에서 assessed_at을 뒤로 돌렸으니, 그보다 늦게 생긴 판정·요약·그림이 없게 맞춘다.
      await db.exec(`update public.user_notice_judgments set created_at = now() - interval '90 days';
        delete from public.user_notice_summaries;`);
      assert.equal(await run(names[1], 1000000), 0);
      const one = (await db.query(`select a.user_id, a.notice_id from public.user_notice_graduation_assessments a
        join public.user_profiles p using (user_id) where p.onboarded_at is not null and a.notice_id = 's80/999999' limit 1`)).rows[0];
      const mine = `user_id = '${one.user_id}' and notice_id = '${one.notice_id}'`;
      const ready = () => db.exec(`update public.user_notice_graduation_assessments
        set status = 'READY', ai_status = 'used', assessed_at = now() - interval '2 hours' where ${mine}`);
      await db.exec(`insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model,summary)
        values ('${one.user_id}', '${one.notice_id}', 'relevant', 'r', 'm', '요약')
        on conflict (user_id,notice_id) do update set created_at = now(), summary = '요약'`);
      assert.equal(await run(names[1], 3), 1);
      assert.equal(await pending(mine), 1);
      await ready();
      assert.equal(await run(names[2], 3), 1);
      await ready();
      await db.exec(`update public.user_notice_judgments set created_at = now() - interval '90 days' where ${mine};
        update public.user_notice_graduation_assessments set ai_status = 'no_key' where ${mine};
        delete from public.user_byok_keys where user_id = '${one.user_id}';
        delete from public.user_ai_keys where user_id = '${one.user_id}'`);
      assert.equal(await run(names[1], 3), 0);
      await db.exec(`insert into public.user_ai_keys(user_id,provider,ciphertext,key_hint,model)
        values ('${one.user_id}', 'groq', repeat('x',60), 'abcd', 'openai/gpt-oss-120b')`);
      assert.equal(await run(names[1], 3), 1);
      await ready();
      await db.exec(`update public.user_profiles set updated_at = now() where user_id = '${one.user_id}'`);
      assert.ok(await run(names[1], 3) > 0);
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('only service_role runs them, settings are kept', async () => {
    const rows = (await db.query(`select proname, prosecdef, proconfig::text as config,
      has_function_privilege('anon', oid, 'execute') as anon, has_function_privilege('authenticated', oid, 'execute') as auth,
      has_function_privilege('service_role', oid, 'execute') as service
      from pg_proc where proname = any($1) and pronargs = 2 and pronamespace = 'public'::regnamespace`, [names])).rows;
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.deepEqual([row.prosecdef, row.anon, row.auth, row.service], [false, false, false, true], row.proname);
      assert.match(row.config, /search_path=/, row.proname);
    }
  });
});

test('judge queue with private bodies: same results and cost, plus the new conditions', { timeout: 900_000 }, async (t) => {
  const db = await build({ withPrivate: true });
  t.after(() => db.close());
  let measured;
  await t.test('nothing to do: cost stays low', async () => {
    measured = await idleBuffers(t, db);
    assert.ok(measured[names[1]].after.hit < measured[names[1]].before.hit * 0.4);
    assert.ok(measured[names[0]].after.hit < measured[names[0]].before.hit * 0.8);
  });

  await t.test('without purged or private rows the results match the old definitions', () => randomized(t, db, 3));

  await t.test('purged postings are neither queued nor rejudged', async () => {
    const run = async (name, limit) => (await db.query(`select public.${name}(${limit}, '{}') as n`)).rows[0].n;
    const count = async (where) => (await db.query(`select count(*)::int as c
      from public.user_notice_graduation_assessments where ${where}`)).rows[0].c;
    await db.exec('begin');
    try {
      await run(names[1], 1000000);
      await db.exec(`update public.user_profiles set updated_at = now() - interval '90 days';
        update public.user_notice_judgments set created_at = now() - interval '90 days';
        delete from public.user_notice_summaries;
        update public.platform_ocr_cache set processed_at = now() - interval '90 days';
        update public.user_notice_graduation_assessments set status = 'READY', ai_status = 'used', assessed_at = now()`);
      await run(names[1], 1000000);
      await db.exec(`update public.user_notice_graduation_assessments set status = 'READY', ai_status = 'used', assessed_at = now();
        insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body,body_purged_at)
          values ('s80/999998', 's80', '999998', '[인턴] 지운 모집', 'https://x.example/p', current_date, now(), now(), null, now())`);
      assert.equal(await run(names[1], 1000000), 0, 'not queued');
      assert.equal(await count(`notice_id = 's80/999998'`), 0);

      // 지운 공고의 판정이 가장 오래돼도 세 자리를 차지하지 않는다.
      const three = (await db.query(`select a.user_id, a.notice_id from public.user_notice_graduation_assessments a
        join public.user_profiles p using (user_id) join public.platform_notices n on n.id = a.notice_id
        join public.platform_sources s on s.id = n.source_id and s.external
        where p.onboarded_at is not null order by n.first_seen desc limit 6`)).rows;
      const gone = [...new Set(three.map((r) => r.notice_id))][0];
      await db.exec(`update public.platform_notices set body = null, body_purged_at = now() where id = '${gone}';
        insert into public.user_notice_summaries(user_id,notice_id,summary,model)
          select user_id, notice_id, '요약', 'm' from public.user_notice_graduation_assessments where notice_id = '${gone}'
          on conflict do nothing;
        update public.user_notice_graduation_assessments set assessed_at = now() - interval '2 days' where notice_id = '${gone}'`);
      assert.equal(await run(names[2], 1000000), 0, 'summary requeue skips purged');
      await db.exec(`update public.user_profiles set updated_at = now() - interval '1 day'`);
      assert.equal(await run(names[1], 3), 0, 'stale requeue skips purged');
      const other = (await db.query(`select a.notice_id from public.user_notice_graduation_assessments a
        join public.user_profiles p using (user_id) join public.platform_notices n on n.id = a.notice_id
        join public.platform_sources s on s.id = n.source_id and s.external
        where p.onboarded_at is not null and n.body_purged_at is null limit 1`)).rows[0].notice_id;
      await db.exec(`update public.user_notice_graduation_assessments set assessed_at = now() - interval '2 days'
        where notice_id = '${other}'`);
      assert.ok(await run(names[1], 3) > 0, 'others are still requeued');
      assert.equal(await count(`notice_id = '${gone}' and status = 'PENDING'`), 0);
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('a title-only translation of a private post is not copied to a public copy', async () => {
    await db.exec('begin');
    try {
      // s81(비공개)의 대표와 사본: s82(공개), s83(비공개). 방향마다 한 쌍씩.
      await db.exec(`update public.platform_sources set body_private = true where id in ('s81', 's83');
        insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body,dup_key)
          select s || '/999997', s, '999997', 'Private twin', 'https://x.example/t', current_date,
            now() - h * interval '1 hour', now(), 'b', null
          from (values ('s81', 3), ('s82', 1), ('s83', 1)) v(s, h);
        update public.platform_notices set dup_key = 'twin-test' where article_no = '999997';
        insert into public.user_notice_translations(user_id,notice_id,title,body,model)
          values ('${uid(1)}', 's81/999997', '제목만', null, 'm');`);
      const copies = async () => (await db.query(`select notice_id, body from public.user_notice_translations
        where user_id = '${uid(1)}' and notice_id in ('s82/999997', 's83/999997') order by 1`)).rows;
      await db.query(`select public.reuse_duplicate_ai(1000000, '{}')`);
      assert.deepEqual(await copies(), [{ notice_id: 's83/999997', body: null }]);
      // 공개 원문의 번역은 지금처럼 복사된다.
      await db.exec(`delete from public.user_notice_translations where notice_id like 's%/999997';
        insert into public.user_notice_translations(user_id,notice_id,title,body,model)
          values ('${uid(1)}', 's82/999997', '제목', '본문', 'm')`);
      await db.query(`select public.reuse_duplicate_ai(1000000, '{}')`);
      assert.ok((await db.query(`select 1 from public.user_notice_translations
        where user_id = '${uid(1)}' and notice_id = 's81/999997' and title = '제목'`)).rows.length === 1);
    } finally {
      await db.exec('rollback');
    }
  });
});
