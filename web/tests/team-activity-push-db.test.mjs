import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const [A, B, C, D] = [1, 2, 3, 4].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const NOW = '2026-12-09T03:00:00Z'; // noon KST
const dir = new URL('../../supabase/migrations/', import.meta.url);
const migrationName = '20261209100000_team_activity_push.sql';
const migration = await readFile(new URL(migrationName, dir), 'utf8');

test('team activity push database contract', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    insert into auth.users values ('${A}'), ('${B}'), ('${C}'), ('${D}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql') && n < migrationName).sort()) {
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
  const notice = () => db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen) values
    ('school/1','school','1','공지 제목','https://www.skku.edu/notice?articleNo=1','2026-12-09',now());`);
  const device = (user, suffix, age = '3 days') => value(`
    insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
    values ($1,$2,$3,$4,$5::timestamptz - $6::interval) returning id as value`,
  [user, `https://fcm.googleapis.com/fcm/send/${suffix}`, 'A'.repeat(87), 'A'.repeat(22), NOW, age]);
  const post = (user = A) => value(`
    insert into team_posts(owner_id,notice_id,notice_title,role,capacity,intro,closes_at,contact)
    values ($1,'school/1','공고 사본','개발',10,'소개',now()+interval '7 days','private-contact') returning id as value`, [user]);
  const apply = (p, user = B, status = 'pending', age = '1 hour') => value(`
    insert into team_applications(post_id,applicant_id,anon_no,message,status,created_at,submitted_at,decided_at)
    values ($1,$2,(select count(*)+1 from team_applications where post_id=$1),'private message',$3,
      $4::timestamptz-interval '5 days',$4::timestamptz-$5::interval,
      case when $3 in ('approved','rejected','withdrawn') then $4::timestamptz-$5::interval end) returning id as value`,
  [p, user, status, NOW, age]);
  const list = async (now = NOW) => {
    await as('service_role');
    return rows('select * from list_team_activity_push_candidates(20,$1)', [now]);
  };
  let dA;
  const claim = async (p, kind = 'application', user = A, sub = dA, now = NOW) => {
    await as('service_role');
    return value('select claim_team_activity_push($1,$2,$3,$4,$5) as value', [user, sub, p, kind, now]);
  };
  const mark = (token, status) => db.query('select mark_team_activity_push($1,$2)', [token, status]);

  await t.test('first apply seeds old submissions and decisions; rerun preserves preferences and new events', async () => {
    await notice(); dA = await device(A, 'bootstrap-a'); await device(B, 'bootstrap-b'); await device(C, 'bootstrap-c');
    const p = await post();
    for (const [user, status] of [[B, 'approved'], [C, 'rejected'], [D, 'pending']]) {
      await db.query(`insert into team_applications(post_id,applicant_id,anon_no,status,created_at,decided_at)
        values ($1,$2,(select count(*)+1 from team_applications),$3,$4::timestamptz-interval '1 hour',
          $4::timestamptz-interval '30 minutes')`, [p, user, status, NOW]);
    }
    await db.exec(migration);
    assert.deepEqual(await list(), []); await admin();
    assert.equal(await value('select count(*)::int as value from team_activity_push_history'), 5);
    assert.equal(await value("select count(*)::int as value from team_activity_push_history where status <> 'sent'"), 0);
    assert.equal(await value('select bool_and(submitted_at=created_at) as value from team_applications'), true);
    const pB = await post(B); await apply(pB, A, 'rejected');
    await db.query('insert into user_preferences(user_id,notify_team_activity) values($1,false)', [A]);
    await db.exec(migration);
    assert.equal(await value('select notify_team_activity as value from user_preferences where user_id=$1', [A]), false);
    assert.equal(await value('select count(*)::int as value from team_activity_push_history'), 5);
    await db.exec('update user_preferences set notify_team_activity=true');
    assert.equal((await list())[0].event_kind, 'rejected'); await admin();
    await db.exec('delete from team_posts; delete from user_push_subscriptions; delete from user_preferences; delete from platform_notices; delete from platform_sources');
  });
  const check = (name, fn) => t.test(name, async () => {
    await db.exec('begin');
    try { await notice(); dA = await device(A, 'a'); await fn(); }
    finally { await db.exec('rollback'); await admin(); }
  });

  await check('zero-policy history and fixed-search-path RPCs are worker-only', async () => {
    const p = await post(); await apply(p); const c = await claim(p); await admin();
    assert.deepEqual(await rows(`select relrowsecurity,(select count(*)::int from pg_policy where polrelid=c.oid) as policies
      from pg_class c where oid='team_activity_push_history'::regclass`), [{ relrowsecurity: true, policies: 0 }]);
    const funcs = await rows(`select p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('anon',p.oid,'execute') as anon,
      has_function_privilege('authenticated',p.oid,'execute') as authenticated,
      has_function_privilege('service_role',p.oid,'execute') as service
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('team_activity_push_ready','list_team_activity_push_candidates',
        'claim_team_activity_push','mark_team_activity_push')`);
    assert.equal(funcs.length, 4);
    for (const f of funcs) {
      assert.equal(f.prosecdef, true); assert.ok(f.proconfig.includes('search_path=""'));
      assert.equal(f.anon, false); assert.equal(f.authenticated, false); assert.equal(f.service, true);
    }
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await as(role, A);
      for (const privilege of ['SELECT','INSERT','UPDATE','DELETE']) {
        assert.equal(await value("select has_table_privilege(current_user,'team_activity_push_history',$1) as value", [privilege]), false);
      }
      await denied('select * from team_activity_push_history');
      if (role === 'service_role') continue;
      for (const sql of ['select * from team_activity_push_ready()', 'select * from list_team_activity_push_candidates()',
        `select claim_team_activity_push('${A}','${dA}','${p}','application')`,
        `select mark_team_activity_push('${c.claim_token}','sent')`, 'select team_application_submission_time()']) await denied(sql);
    }
  });

  await check('groups pending applications by post and device and consumes only claimed events once', async () => {
    const p = await post(); const first = await apply(p); await apply(p, C);
    assert.deepEqual(await list(), [{ user_id: A, subscription_id: dA, post_id: p, event_kind: 'application', event_count: 2 }]);
    const c = await claim(p); assert.equal(c.event_count, 2); assert.equal(c.title, '공지 제목');
    assert.deepEqual(Object.keys(c).sort(), ['claim_token','user_id','subscription_id','post_id','event_kind','notice_id','title',
      'endpoint','p256dh','auth_secret','event_count'].sort());
    assert.equal(await claim(p), null); assert.deepEqual(await list(), []);
    await mark(c.claim_token, 'sent'); await admin(); await apply(p, D);
    assert.equal((await list())[0].event_count, 1);
    const next = await claim(p); await mark(next.claim_token, 'sent'); await admin();
    assert.equal(await value('select count(*)::int as value from team_activity_push_history where application_id=$1', [first]), 1);
    const secondDevice = await device(A, 'a2');
    assert.equal((await list())[0].subscription_id, secondDevice); assert.equal((await list())[0].event_count, 3);
  });

  await check('approved and rejected decisions go only to their own applicants, pending only to owner', async () => {
    const p = await post(); await apply(p, B, 'approved'); await apply(p, C, 'rejected'); await apply(p, D);
    const dB = await device(B, 'b'); const dC = await device(C, 'c'); await device(D, 'd');
    const candidates = await list();
    assert.deepEqual(candidates.map((r) => [r.user_id, r.event_kind, r.event_count]).sort(), [
      [A, 'application', 1], [B, 'approved', 1], [C, 'rejected', 1],
    ]);
    assert.equal(await claim(p, 'approved', A), null); assert.equal(await claim(p, 'application', B, dB), null);
    assert.equal(await claim(p, 'approved', B, dA), null); assert.equal(await claim(p, 'rejected', B, dB), null);
    assert.equal(await claim(p, 'approved', C, dC), null);
    assert.equal((await claim(p, 'approved', B, dB)).event_count, 1);
    assert.equal((await claim(p, 'rejected', C, dC)).event_count, 1);
  });

  await check('excludes own actions, withdrawals, and decisions without a timestamp', async () => {
    const p = await post(); await apply(p, A); await apply(p, B, 'withdrawn');
    const a = await apply(p, C, 'approved'); await device(C, 'c');
    await db.query('update team_applications set decided_at=null where id=$1', [a]);
    assert.deepEqual(await list(), []); assert.equal(await claim(p), null);
  });

  await check('both directions of blocking suppress both notification kinds at claim', async () => {
    const p = await post(); await apply(p); await apply(p, C, 'approved'); const dC = await device(C, 'c');
    for (const [blocker, blocked] of [[A, B], [B, A]]) {
      await admin(); await db.query('insert into user_blocks(blocker_id,blocked_id) values($1,$2)', [blocker, blocked]);
      assert.equal(await claim(p), null); await admin(); await db.exec('delete from user_blocks');
    }
    for (const [blocker, blocked] of [[A, C], [C, A]]) {
      await admin(); await db.query('insert into user_blocks(blocker_id,blocked_id) values($1,$2)', [blocker, blocked]);
      assert.equal(await claim(p, 'approved', C, dC), null); await admin(); await db.exec('delete from user_blocks');
    }
    assert.equal((await list()).length, 2);
  });

  await check('hidden and deleted posts and deleted notices are rechecked for all event kinds', async () => {
    const p = await post(); await apply(p); await apply(p, C, 'approved'); const dC = await device(C, 'c');
    assert.equal((await list()).length, 2); await admin();
    for (const field of ['hidden_at','deleted_at']) {
      await db.query(`update team_posts set ${field}=now() where id=$1`, [p]);
      assert.deepEqual(await list(), []); assert.equal(await claim(p), null);
      assert.equal(await claim(p, 'approved', C, dC), null); await admin();
      await db.query(`update team_posts set ${field}=null where id=$1`, [p]);
    }
    await db.exec('delete from platform_notices');
    assert.deepEqual(await list(), []); assert.equal(await claim(p, 'approved', C, dC), null);
  });

  await check('three real reports hide a post before claim', async () => {
    const p = await post(); await apply(p);
    assert.equal((await list()).length, 1);
    for (const reporter of [B, C, D]) { await as('authenticated', reporter); await db.query('select team_report($1)', [p]); }
    assert.deepEqual(await list(), []); assert.equal(await claim(p), null);
  });

  await check('settings and missing devices affect each recipient independently', async () => {
    const p = await post(); await apply(p); await apply(p, C, 'rejected');
    await db.query('insert into user_preferences(user_id,notify_team_activity) values($1,false)', [A]);
    assert.deepEqual(await list(), []); assert.equal(await claim(p), null); await admin();
    const dC = await device(C, 'c'); assert.equal((await list())[0].user_id, C); await admin();
    await db.query('insert into user_preferences(user_id,notify_team_activity) values($1,false)', [C]);
    assert.equal(await claim(p, 'rejected', C, dC), null); await admin();
    await db.exec('update user_preferences set notify_team_activity=true; delete from user_push_subscriptions');
    assert.deepEqual(await list(), []); assert.equal(await claim(p), null);
  });

  await check('24h and registration boundaries use submission or decision time, never original creation', async () => {
    for (const status of ['pending','approved','rejected']) {
      await admin(); await db.exec('delete from team_posts');
      const p = await post(); await device(B, `b-${status}`, '2 hours');
      const a = await apply(p, B, status, '24 hours 1 second');
      assert.deepEqual(await list(), []); await admin();
      const field = status === 'pending' ? 'submitted_at' : 'decided_at';
      const recipient = status === 'pending' ? A : B;
      await db.query(`update team_applications set ${field}=$2::timestamptz-interval '24 hours' where id=$1`, [a, NOW]);
      if (status === 'pending') assert.equal((await list())[0].event_count, 1);
      else assert.deepEqual(await list(), []); // decision predates B's device
      await admin();
      await db.query(`update team_applications set ${field}=$2::timestamptz-interval '2 hours' where id=$1`, [a, NOW]);
      assert.equal((await list())[0].user_id, recipient); await admin();
      await db.query(`update team_applications set ${field}=$2::timestamptz+interval '1 second' where id=$1`, [a, NOW]);
      assert.deepEqual(await list(), []); await admin(); await db.query('delete from user_push_subscriptions where user_id=$1', [B]);
    }
    await db.exec('delete from team_posts'); const p = await post(); await apply(p);
    await db.query('update user_push_subscriptions set created_at=$1::timestamptz-interval \'30 minutes\' where id=$2', [NOW,dA]);
    assert.deepEqual(await list(), []); assert.equal(await claim(p), null);
  });

  await check('quiet hours defer both kinds without consuming events, including KST overnight', async () => {
    const p = await post(); await apply(p); await apply(p, C, 'approved'); const dC = await device(C, 'c');
    for (const user of [A,C]) await db.query("insert into user_preferences(user_id,quiet_start,quiet_end) values($1,'11:00','13:00')", [user]);
    assert.deepEqual(await list(), []); assert.equal(await claim(p), null); assert.equal(await claim(p, 'approved', C, dC), null);
    await admin(); assert.equal(await value('select count(*)::int as value from team_activity_push_history'), 0);
    assert.equal((await list('2026-12-09T04:00:00Z')).length, 2); await admin();
    await db.exec("update user_preferences set quiet_start='22:00',quiet_end='08:00'");
    assert.deepEqual(await list('2026-12-09T14:00:00Z'), []);
  });

  await check('fresh claim token, 30-minute lease, stale marks, and three-attempt cap for each kind', async () => {
    const p = await post(); await apply(p); await apply(p, C, 'approved'); const dC = await device(C, 'c');
    for (const [kind,user,sub] of [['application',A,dA], ['approved',C,dC]]) {
      const first = await claim(p,kind,user,sub); await mark(first.claim_token,'failed');
      assert.equal(await claim(p,kind,user,sub),null); await admin();
      await db.exec("update team_activity_push_history set updated_at=statement_timestamp()-interval '31 minutes'");
      const second = await claim(p,kind,user,sub); assert.notEqual(first.claim_token,second.claim_token);
      await mark(first.claim_token,'sent'); await mark(second.claim_token,'invalid'); await admin();
      assert.equal(await value('select status as value from team_activity_push_history where claim_token=$1', [second.claim_token]), 'pending');
      await db.exec("update team_activity_push_history set updated_at=statement_timestamp()-interval '31 minutes'");
      const third = await claim(p,kind,user,sub); await mark(second.claim_token,'sent'); await mark(third.claim_token,'failed'); await admin();
      await db.exec("update team_activity_push_history set updated_at=statement_timestamp()-interval '31 minutes'");
      assert.equal(await claim(p,kind,user,sub),null);
    }
    assert.deepEqual(await list(), []);
  });

  await check('authenticated preferences and even accidentally granted history remain isolated', async () => {
    const p = await post(); await apply(p); const c = await claim(p); await mark(c.claim_token,'sent'); await admin();
    await as('authenticated',A); await db.query('insert into user_preferences(user_id) values($1)', [A]);
    assert.equal(await value('select notify_team_activity as value from user_preferences'), true);
    await db.query('update user_preferences set notify_team_activity=false where user_id=$1', [A]);
    await as('authenticated',B); assert.deepEqual(await rows('select * from user_preferences'), []);
    assert.deepEqual(await rows('update user_preferences set notify_team_activity=true where user_id=$1 returning user_id', [A]), []);
    await denied('insert into user_preferences(user_id) values($1)', [A]); await admin();
    await db.exec('grant select,update,delete on team_activity_push_history to authenticated');
    for (const user of [A,B]) {
      await as('authenticated',user); assert.deepEqual(await rows('select * from team_activity_push_history'), []);
      assert.deepEqual(await rows("update team_activity_push_history set status='sent' returning application_id"), []);
      assert.deepEqual(await rows('delete from team_activity_push_history returning application_id'), []);
    }
    await admin(); await db.query('delete from user_push_subscriptions where id=$1', [dA]);
    assert.equal(await value('select count(*)::int as value from team_activity_push_history'), 0);
  });

  await check('real apply/decide/withdraw/reapply preserve original timestamps and notify each new event', async () => {
    const p = await post(); const dB = await device(B, 'b');
    await as('authenticated',B); const a = await value('select team_apply($1,$2) as value', [p,'비공개']);
    await admin(); const created = await value('select created_at::text as value from team_applications where id=$1', [a]);
    const future = '2099-01-01T00:00:00Z'; // use actual DB time for real RPC timestamps
    const realNow = async () => value('select statement_timestamp()::text as value');
    let now = await realNow(); const first = await claim(p,'application',A,dA,now); await mark(first.claim_token,'sent');
    await as('authenticated',A); await db.query("select team_decide($1,'approved')", [a]); await admin();
    now = await realNow(); const approved = await claim(p,'approved',B,dB,now); assert.ok(approved);
    await mark(approved.claim_token,'sent');
    await as('authenticated',B); await db.query('select team_withdraw($1)', [p]); await admin();
    assert.deepEqual(await list(await realNow()), []);
    await as('authenticated',B); assert.equal(await value('select team_apply($1) as value', [p]), a); await admin();
    assert.equal(await value('select created_at::text as value from team_applications where id=$1', [a]), created);
    assert.equal(await value('select decided_at is null as value from team_applications where id=$1', [a]), true);
    now = await realNow(); const second = await claim(p,'application',A,dA,now); assert.ok(second);
    assert.notEqual(first.claim_token,second.claim_token); await mark(second.claim_token,'sent');
    await as('authenticated',A); await db.query("select team_decide($1,'rejected')", [a]); await admin();
    const rejected = await claim(p,'rejected',B,dB,await realNow()); assert.ok(rejected);
    await mark(rejected.claim_token,'sent'); assert.deepEqual(await list(await realNow()), []);
    assert.deepEqual(await list(future), []);
  });
});
