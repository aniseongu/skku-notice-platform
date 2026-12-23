import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

const [A, B, C, D] = [1, 2, 3, 4].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const NOW = '2026-12-08T03:00:00Z'; // noon KST
const dir = new URL('../../supabase/migrations/', import.meta.url);
const migration = await readFile(new URL('20261208210000_question_reply_push.sql', dir), 'utf8');
// 댓글 migration이 알림 함수를 다시 정의하므로, 다시 적용할 때도 운영 순서(예전 것 뒤에 댓글)를 지킨다.
const comments = await readFile(new URL('20261225100000_notice_comments.sql', dir), 'utf8');

test('question reply push database contract', async (t) => {
  const db = new PGlite();
  await installStorageFixture(db);
  t.after(() => db.close());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    insert into auth.users values ('${A}'), ('${B}'), ('${C}'), ('${D}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(name, dir), 'utf8'));
  }
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const value = async (sql, args = []) => (await rows(sql, args))[0].value;
  const as = async (role, user = '') => {
    await db.exec(`reset role; set role ${role}`);
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
  };
  const admin = () => db.exec('reset role');
  const denied = async (sql, args = []) => {
    await db.exec('savepoint denied');
    await assert.rejects(db.query(sql, args), { code: '42501' });
    await db.exec('rollback to denied');
  };
  const device = (user, suffix) => value(`insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
    values ($1,$2,$3,$4,$5::timestamptz - interval '3 days') returning id as value`,
  [user, `https://fcm.googleapis.com/fcm/send/${suffix}`, 'A'.repeat(87), 'A'.repeat(22), NOW]);
  const question = (user = A) => value(`insert into qe_posts(kind,user_id,question_notice_id,body,created_at)
    values ('question',$1,'school/1','질문',$2) returning id as value`, [user, NOW]);
  const answer = (parent, user = B, age = '1 hour') => value(`
    insert into qe_posts(kind,user_id,question_notice_id,parent_id,body,created_at)
    values ('question',$1,'school/1',$2,'비공개 답변',$3::timestamptz - $4::interval) returning id as value`,
  [user, parent, NOW, age]);
  const list = async (now = NOW) => {
    await as('service_role');
    return rows('select * from list_question_reply_push_candidates(20,$1)', [now]);
  };
  let dA;
  const claim = async (q, user = A, sub = dA, now = NOW) => {
    await as('service_role');
    return value('select claim_question_reply_push($1,$2,$3,$4) as value', [user, sub, q, now]);
  };
  const mark = (token, status) => db.query('select mark_question_reply_push($1,$2)', [token, status]);
  // Apply the full transaction-owning migration again with an existing setting and delivery log.
  await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen) values
    ('school/1','school','1','공지 제목','https://www.skku.edu/notice?articleNo=1','2026-12-08',now());`);
  dA = await device(A, 'idempotency');
  const existingQuestion = await question(); await answer(existingQuestion);
  const existingClaim = await claim(existingQuestion); await mark(existingClaim.claim_token, 'sent'); await admin();
  await db.query('insert into user_preferences(user_id,notify_question_replies) values ($1,false)', [A]);
  await db.exec(migration);
  await db.exec(comments);
  assert.equal(await value('select notify_question_replies as value from user_preferences where user_id=$1', [A]), false);
  assert.deepEqual(await rows('select status from question_reply_push_history'), [{ status: 'sent' }]);
  await db.exec("delete from platform_notices; delete from platform_sources; delete from user_preferences; delete from user_push_subscriptions");
  const check = async (name, fn) => t.test(name, async () => {
    await db.exec('begin');
    try {
      await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
        insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen) values
        ('school/1','school','1','공지 제목','https://www.skku.edu/notice?articleNo=1','2026-12-08',now());`);
      dA = await device(A, 'a');
      await fn();
    } finally { await db.exec('reset role; rollback'); }
  });

  await check('RLS has zero policies, no direct grants, and all functions are worker-only', async () => {
    const q = await question(); await answer(q);
    const c = await claim(q); await admin();
    assert.deepEqual(await rows(`select relrowsecurity, (select count(*)::int from pg_policy where polrelid=c.oid) as policies
      from pg_class c where oid='question_reply_push_history'::regclass`), [{ relrowsecurity: true, policies: 0 }]);
    const funcs = await rows(`select p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('anon',p.oid,'execute') as anon,
      has_function_privilege('authenticated',p.oid,'execute') as authenticated,
      has_function_privilege('service_role',p.oid,'execute') as service
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('question_reply_push_ready','list_question_reply_push_candidates',
        'claim_question_reply_push','mark_question_reply_push')`);
    assert.equal(funcs.length, 4);
    for (const f of funcs) {
      assert.equal(f.prosecdef, true, f.proname); assert.ok(f.proconfig.includes('search_path=""'), f.proname);
      assert.equal(f.anon, false); assert.equal(f.authenticated, false); assert.equal(f.service, true);
    }
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await as(role, A);
      for (const privilege of ['SELECT','INSERT','UPDATE','DELETE']) {
        assert.equal(await value("select has_table_privilege(current_user,'question_reply_push_history',$1) as value", [privilege]), false);
      }
      await denied('select * from question_reply_push_history');
      if (role === 'service_role') continue;
      for (const sql of ['select * from question_reply_push_ready()', 'select * from list_question_reply_push_candidates()',
        `select claim_question_reply_push('${A}','${dA}','${q}')`,
        `select mark_question_reply_push('${c.claim_token}','sent')`]) await denied(sql);
    }
  });

  await check('groups new answers and processes each answer once per device', async () => {
    const q = await question(); const ids = [await answer(q), await answer(q, C)];
    assert.deepEqual(await list(), [{ user_id: A, subscription_id: dA, question_id: q, answer_count: 2 }]);
    const c = await claim(q);
    assert.equal(c.answer_count, 2); assert.equal(c.kind, 'reply'); assert.equal(c.title, '공지 제목'); assert.equal(c.notice_id, 'school/1');
    assert.ok(!('body' in c) && !('answer_id' in c) && !('author_id' in c));
    assert.equal(await claim(q), null); assert.deepEqual(await list(), []);
    await mark(c.claim_token, 'sent'); await admin();
    const third = await answer(q);
    assert.equal((await list())[0].answer_count, 1);
    const next = await claim(q); assert.equal(next.answer_count, 1); await mark(next.claim_token, 'sent');
    await admin();
    assert.deepEqual((await rows('select answer_id from question_reply_push_history order by answer_id')).map((r) => r.answer_id), [...ids, third].sort());
    const otherDevice = await device(A, 'a2');
    assert.equal((await list())[0].subscription_id, otherDevice); assert.equal((await list())[0].answer_count, 3);
  });

  await check('excludes own, hidden, deleted, old and future answers; includes the 24h boundary', async () => {
    const q = await question(); await answer(q, A);
    const hidden = await answer(q); const deleted = await answer(q);
    await db.query('update qe_posts set hidden_at=now() where id=$1', [hidden]);
    await db.query('update qe_posts set deleted_at=now() where id=$1', [deleted]);
    await answer(q, B, '24 hours 1 second'); await answer(q, B, '-1 second');
    const edge = await answer(q, B, '24 hours');
    assert.equal((await list())[0].answer_count, 1); assert.equal((await claim(q)).answer_count, 1);
    await admin(); assert.deepEqual(await rows('select answer_id from question_reply_push_history'), [{ answer_id: edge }]);
  });

  await check('blocks in either direction and hidden/deleted questions are rechecked at claim', async () => {
    const q = await question(); await answer(q); assert.equal((await list()).length, 1);
    for (const [blocker, blocked] of [[A, B], [B, A]]) {
      await admin(); await db.query('insert into qe_blocks(blocker_id,blocked_id) values($1,$2)', [blocker, blocked]);
      assert.deepEqual(await list(), []); assert.equal(await claim(q), null);
      await admin(); await db.exec('delete from qe_blocks');
    }
    for (const field of ['hidden_at', 'deleted_at']) {
      await db.query(`update qe_posts set ${field}=now() where id=$1`, [q]);
      assert.deepEqual(await list(), []); assert.equal(await claim(q), null);
      await admin(); await db.query(`update qe_posts set ${field}=null where id=$1`, [q]);
    }
    await db.query('update qe_posts set hidden_at=now() where parent_id=$1', [q]);
    assert.equal(await claim(q), null);
  });

  await check('setting off, missing device and deleted notice cannot be claimed', async () => {
    const q = await question(); await answer(q);
    await db.query('insert into user_preferences(user_id,notify_question_replies) values($1,false)', [A]);
    assert.deepEqual(await list(), []); assert.equal(await claim(q), null);
    await admin(); await db.exec('update user_preferences set notify_question_replies=true');
    assert.equal((await list()).length, 1);
    await admin(); await db.query('delete from user_push_subscriptions where id=$1', [dA]);
    await device(B, 'b'); assert.deepEqual(await list(), []); assert.equal(await claim(q), null);
    await admin(); dA = await device(A, 'a-again'); assert.equal((await list()).length, 1);
    await admin(); await db.exec("delete from platform_notices where id='school/1'");
    assert.deepEqual(await list(), []); assert.equal(await claim(q), null);
  });

  await check('three reports hide the answer before claim, using the real report RPC', async () => {
    const q = await question(); const a = await answer(q);
    assert.equal((await list())[0].answer_count, 1);
    for (const reporter of [A, C, D]) {
      await as('authenticated', reporter); await db.query('select qe_report($1)', [a]);
    }
    assert.deepEqual(await list(), []); assert.equal(await claim(q), null);
  });

  await check('quiet hours postpone answers without consuming them, with KST overnight support', async () => {
    const q = await question(); await answer(q); assert.equal((await list()).length, 1); await admin();
    await db.query("insert into user_preferences(user_id,quiet_start,quiet_end) values($1,'11:00','13:00')", [A]);
    assert.deepEqual(await list(), []); assert.equal(await claim(q), null); await admin();
    assert.equal(await value('select count(*)::int as value from question_reply_push_history'), 0);
    const after = '2026-12-08T04:00:00Z';
    assert.equal((await list(after))[0].answer_count, 1); assert.equal((await claim(q, A, dA, after)).answer_count, 1);
    await admin(); await db.exec("update user_preferences set quiet_start='22:00',quiet_end='08:00'");
    assert.deepEqual(await list('2026-12-08T14:00:00Z'), []);
  });

  await check('retry lease, fresh token, stale mark protection and three-attempt limit', async () => {
    const q = await question(); await answer(q); const first = await claim(q);
    await mark(first.claim_token, 'failed'); assert.equal(await claim(q), null); await admin();
    await db.exec("update question_reply_push_history set updated_at=statement_timestamp()-interval '31 minutes'");
    const second = await claim(q); assert.notEqual(second.claim_token, first.claim_token);
    await mark(first.claim_token, 'sent'); await mark(second.claim_token, 'invalid'); await admin();
    assert.equal(await value('select status as value from question_reply_push_history'), 'pending');
    assert.equal(await value('select attempt_count as value from question_reply_push_history'), 2);
    // Simulate a crashed worker: pending is retryable after the same lease.
    await db.exec("update question_reply_push_history set updated_at=statement_timestamp()-interval '31 minutes'");
    const third = await claim(q); await mark(second.claim_token, 'failed'); await mark(third.claim_token, 'failed');
    await admin(); await db.exec("update question_reply_push_history set updated_at=statement_timestamp()-interval '31 minutes'");
    assert.equal(await claim(q), null); assert.deepEqual(await list(), []);
  });

  await check('preferences, claims and zero-policy history are isolated between users', async () => {
    const qA = await question(); const qB = await question(B); await answer(qA, C); await answer(qB, C);
    const dB = await device(B, 'b');
    assert.equal(await claim(qA, B, dB), null); assert.equal(await claim(qA, A, dB), null); assert.equal(await claim(qB, B, dA), null);
    await claim(qA); const cB = await claim(qB, B, dB); await mark(cB.claim_token, 'sent'); await admin();
    assert.deepEqual(await rows('select user_id,status from question_reply_push_history order by user_id'), [
      { user_id: A, status: 'pending' }, { user_id: B, status: 'sent' },
    ]);
    await as('authenticated', A); await db.query('insert into user_preferences(user_id) values($1)', [A]);
    assert.equal(await value('select notify_question_replies as value from user_preferences'), true);
    await db.query('update user_preferences set notify_question_replies=false where user_id=$1', [A]);
    await as('authenticated', B); assert.deepEqual(await rows('select * from user_preferences'), []);
    assert.deepEqual(await rows('update user_preferences set notify_question_replies=true where user_id=$1 returning user_id', [A]), []);
    await denied('insert into user_preferences(user_id) values($1)', [A]);
    await admin(); await db.exec('grant select,update,delete on question_reply_push_history to authenticated');
    await as('authenticated', A); assert.deepEqual(await rows('select * from question_reply_push_history'), []);
    assert.deepEqual(await rows("update question_reply_push_history set status='sent' returning answer_id"), []);
    assert.deepEqual(await rows('delete from question_reply_push_history returning answer_id'), []);
    await admin(); await db.query('delete from user_push_subscriptions where id=$1', [dA]);
    assert.equal(await value('select count(*)::int as value from question_reply_push_history'), 1);
  });
});
