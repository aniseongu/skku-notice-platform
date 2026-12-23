import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildFixture, migration, migrationsDir, uid } from './db-cost-fixture.mjs';

// 20261223100000_db_cost_cut.sql은 비용만 줄인다. 운영 규모 자료에서 옛 정의와 새 정의의
// 출력·변경 결과가 같고, 무거운 세 질의가 더 빨라졌는지 본다.
const dormant = `array['${uid(2)}','${uid(14)}']::uuid[]`;

// 한 트랜잭션에서 시각(now())에 기대는 열을 지우고 비교한 뒤 되돌린다.
async function effects(db, call, tables) {
  await db.exec('begin; set local role service_role');
  try {
    const result = (await db.query(call)).rows;
    await db.exec('reset role');
    const state = {};
    for (const [table, cols] of tables) {
      state[table] = (await db.query(`select ${cols} from public.${table} order by user_id, notice_id`)).rows;
    }
    return { result, state };
  } finally {
    await db.exec('rollback');
  }
}

const judged = 'user_id, notice_id, verdict, reason, created_at, summary, deadline, deadline_checked';
const assessed = 'user_id, notice_id, status, input_hash, ai_status, assessed_at';

async function snapshot(db) {
  const reuse = [['user_notice_judgments', judged], ['user_notice_translations', 'user_id, notice_id, title, body, attempts'],
    ['user_notice_graduation_assessments', assessed]];
  const out = {
    reuse: await effects(db, `select public.reuse_duplicate_ai(1000000, ${dormant})`, reuse),
    reuseOne: await effects(db, 'select public.reuse_duplicate_ai(1000000)', reuse),
    reuseLimited: (await effects(db, `select public.reuse_duplicate_ai(5, ${dormant})`, [])).result,
    enqueue: await effects(db, `select public.enqueue_graduation_assessments(1000000, ${dormant})`,
      [['user_notice_graduation_assessments', assessed]]),
    enqueueLimited: await effects(db, `select public.enqueue_graduation_assessments(10, ${dormant})`,
      [['user_notice_graduation_assessments', assessed]]),
    school: [],
    words: (await db.query(`select id, public.notice_matched_words(id, title, body,
      array[' 장학 ','장학','하계 인턴','동계','없는말','그림 글자','', null]) as w from public.platform_notices order by id`)).rows,
    eligible: (await db.query(`select * from public.notice_push_eligible
      order by subscription_id, notice_id, kind, change_marker`)).rows,
    candidates: (await db.query('select * from public.list_notice_push_candidates(100)')).rows,
  };
  for (let u = 1; u <= 12; u += 1) {
    out.school.push((await db.query(`select * from public.list_byok_pending_school('${uid(u)}')`)).rows);
  }
  return out;
}

async function timings(db) {
  const out = {};
  for (const [name, query] of [
    ['reuse', `select public.reuse_duplicate_ai(200, ${dormant})`],
    ['enqueue', `select public.enqueue_graduation_assessments(10, ${dormant})`],
    ['push', 'select * from public.list_notice_push_candidates(20)'],
    ['school', `select * from public.list_byok_pending_school('${uid(1)}')`],
  ]) {
    const runs = [];
    for (let i = 0; i < 3; i += 1) {
      await db.exec('begin');
      const start = performance.now();
      await db.query(query);
      runs.push(performance.now() - start);
      await db.exec('rollback');
    }
    out[name] = Math.round(runs.sort((a, b) => a - b)[1]);
  }
  return out;
}

test('db cost cut keeps results and is faster', { timeout: 600_000 }, async (t) => {
  const db = await buildFixture();
  t.after(() => db.close());
  // 분기가 빠짐없이 지나가게: 수정된 글, 저장한 글, AI 키만 있는 사용자, 사본 판정 빈자리.
  await db.exec(`
    update public.platform_notices set changed_at = now() - interval '1 hour', change_kind = '본문'
      where id in (select notice_id from public.user_notification_history order by notice_id limit 40)
         or (article_no::int % 29 = 0);
    update public.platform_notices set first_seen = now() - interval '1 hour', images = '["https://x.example/none"]', body = ''
      where article_no::int % 151 = 0;
    insert into public.user_notice_states(user_id, notice_id, is_saved)
      select d.user_id, n.id, true from public.user_push_subscriptions d join public.user_source_subscriptions s on s.user_id = d.user_id
      join public.platform_notices n on n.source_id = s.source_id and n.article_no::int % 7 = 0 on conflict do nothing;
    delete from public.user_notice_judgments where notice_id in (select id from public.platform_notices where article_no::int % 17 = 0);
    update public.user_notice_graduation_assessments set ai_status = 'limit'
      where user_id = '${uid(12)}';
    analyze;
  `);
  const before = await snapshot(db);
  const beforeTimes = await timings(db);
  const sql = await readFile(new URL(migration, migrationsDir), 'utf8');
  await db.exec(sql);
  await db.exec(sql);
  await db.exec('analyze');
  const after = await snapshot(db);
  const afterTimes = await timings(db);
  await db.exec("set track_functions = 'all'; select pg_stat_reset()");
  await db.query('select * from public.list_notice_push_candidates(20)');
  await db.exec('select pg_stat_force_next_flush()');
  const calls = Object.fromEntries((await db.query('select funcname, calls::int from pg_stat_user_functions where calls > 0')).rows
    .map((r) => [r.funcname, r.calls]));
  t.diagnostic(`push function calls ${JSON.stringify(calls)}; eligible ${after.eligible.length}`);

  await t.test('the fixture exercises every path', () => {
    assert.ok(Number(before.reuse.result[0].reuse_duplicate_ai) > 50);
    assert.ok(Number(before.enqueue.result[0].enqueue_graduation_assessments) > 3);
    assert.ok(before.candidates.length > 20);
    assert.ok(before.eligible.some((r) => r.kind === 'changed'));
    assert.ok(before.eligible.some((r) => r.matched_words.length > 0));
    assert.ok(before.eligible.some((r) => Number(r.notice_id.slice(1).split('/')[0]) > 78), 'external AI arm');
    assert.ok(before.school.some((rows) => rows.length > 0));
  });

  await t.test('same outputs and effects', () => {
    for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], key);
  });

  await t.test('only service_role reads the pair view', async () => {
    for (const role of ['anon', 'authenticated', 'unprivileged']) {
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(db.query('select * from public.notice_dup_pairs limit 1'), { code: '42501' });
      } finally {
        await db.exec('reset role');
      }
    }
  });

  await t.test('faster', () => {
    t.diagnostic(`ms before ${JSON.stringify(beforeTimes)} after ${JSON.stringify(afterTimes)}`);
    // 전체 시험과 함께 돌면 시간이 흔들리므로 세 질의의 합만 느슨하게 본다(단독 실행: 각각 2~5배 빠르다).
    const total = (times) => times.reuse + times.enqueue + times.push;
    assert.ok(total(afterTimes) < total(beforeTimes) * 0.8, 'reuse + enqueue + push');
  });
});
