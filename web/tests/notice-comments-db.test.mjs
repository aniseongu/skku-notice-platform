import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 공지 댓글: 익명 번호, 글쓴이·운영진 표시, 분당 2개, 숨긴 공지, 비로그인 거부, 동아리 글 새 댓글 알림.
const dir = new URL('../../supabase/migrations/', import.meta.url);
const [writer, operator, reader, other] = [1, 2, 3, 4].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const post = 'club-campus/1';
const school = 'school/1';

async function setup(t) {
  const db = new PGlite();
  await installStorageFixture(db);
  t.after(() => db.close());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    insert into auth.users values ('${writer}'),('${operator}'),('${reader}'),('${other}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`
    insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice') on conflict do nothing;
    insert into platform_sources(id,name,url) values ('club-campus','교내 동아리','https://example.test/c'),('club-flagged','숨김','https://example.test/f') on conflict do nothing;
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen) values
      ('${school}','school','1','학교 공지','https://www.skku.edu/1','2026-12-01',now()),
      ('${post}','club-campus','1','패거리 부원 모집','https://example.test/1','2026-12-01',now());
    insert into clubs(name,kind,source_url) values ('패거리','central','https://x');
    insert into notice_club_meta(notice_id,club_id,category,origin,origin_post_id)
      select '${post}', id, 'central', 'submitted', '1' from clubs where name='패거리';
    insert into club_submissions(notice_id,submitted_by,name_key) values ('${post}','${writer}','패거리');`);
  return db;
}

const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const value = async (db, sql, args = []) => (await rows(db, sql, args))[0].value;
const as = async (db, user = '', role = 'authenticated') => {
  await db.exec(`reset role; set role ${role}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
};
const admin = (db) => db.exec('reset role');
// 화면처럼, 보고 있는 표시(viewer_role)를 함께 보낸다.
const raw = (db, body = '댓글', parent = null, notice = post) => value(db,
  "select qe_create_question($1,$2,$3, coalesce(qe_list_comments($1)->>'viewer_role','anon')) as value", [notice, body, parent]);
/** 앞선 기록을 1분 밖으로 밀고 그 사용자로 쓴다(분당 제한은 따로 본다). */
const write = async (db, user, body = '댓글', parent = null, notice = post) => {
  await admin(db);
  await db.query("update qe_actions set at = at - interval '61 seconds' where user_id = $1", [user]);
  await as(db, user);
  return raw(db, body, parent, notice);
};
const list = async (db, user, notice = post) => {
  await as(db, user);
  return value(db, 'select qe_list_comments($1) as value', [notice]);
};
const operate = async (db) => { await admin(db); await db.exec(`insert into club_operators(club_id,user_id) select id,'${operator}' from clubs where name='패거리'`); };

test('writer and operator are labelled, others get fixed per-notice numbers and no identifiers leak', async (t) => {
  const db = await setup(t);
  await operate(db);
  const q = await write(db, reader, '언제 모여요?');
  const answer = await write(db, writer, '수요일이에요', q);
  await write(db, operator, '환영해요');
  await write(db, other, '저도 궁금해요');
  await write(db, reader, '한 번 더');
  const seen = await list(db, reader);
  assert.deepEqual(Object.keys(seen).sort(), ['comments', 'has_operator', 'open', 'viewer_role']);
  assert.deepEqual([seen.open, seen.has_operator, seen.viewer_role], [true, true, null]);
  assert.deepEqual(seen.comments.map((c) => [c.role, c.anon_no, c.mine]), [[null, 1, true], ['writer', null, false], ['operator', null, false], [null, 2, false], [null, 1, true]]);
  assert.deepEqual(Object.keys(seen.comments[0]).sort(), ['anon_no', 'body', 'created_at', 'detached', 'hidden', 'id', 'mine', 'parent_id', 'role']);
  const wire = JSON.stringify(seen);
  for (const id of [writer, operator, reader, other]) assert.equal(wire.includes(id), false);
  assert.equal((await list(db, writer)).viewer_role, 'writer');
  assert.equal((await list(db, operator)).viewer_role, 'operator');
  // 지워도 번호는 그대로이고, 같은 사람이 다시 쓰면 같은 번호다. 다른 글에서는 새로 1번부터.
  await as(db, reader);
  await db.query('select qe_delete($1)', [q]);
  await write(db, reader, '다시');
  const after = await list(db, other);
  assert.equal(after.comments.filter((c) => c.anon_no === 1).length, 2);
  assert.equal(after.comments.find((c) => c.anon_no === 2).mine, true);
  assert.equal(after.comments.find((c) => c.id === answer).parent_id, q);   // 지운 댓글의 답글은 빈 자리 아래에 남는다
  await write(db, other, '학교 공지 댓글', null, school);
  assert.deepEqual((await list(db, reader, school)).comments.map((c) => [c.anon_no, c.role]), [[1, null]]);
  assert.equal((await list(db, writer, school)).viewer_role, null);   // 다른 글에서는 글쓴이가 아니다
});

test('the role is stamped when writing: becoming an operator does not reveal earlier anonymous comments', async (t) => {
  const db = await setup(t);
  await write(db, operator, '아직 운영진이 아니에요');
  assert.equal((await list(db, reader)).has_operator, false);
  await operate(db);
  await write(db, operator, '이제 운영진이에요');
  assert.deepEqual((await list(db, reader)).comments.map((c) => c.role), [null, 'operator']);
});

test('two new posts a minute per account, also when sent at once', async (t) => {
  const db = await setup(t);
  await as(db, reader);
  const results = await Promise.allSettled([raw(db), raw(db), raw(db), raw(db)]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  assert.match(results[2].reason.message, /qe_rate_limited/);
  await assert.rejects(raw(db, '다른 글도', null, school), { message: 'qe_rate_limited' });
  await as(db, other);
  await raw(db);
  await admin(db);
  await db.query("update qe_actions set at = at - interval '61 seconds' where user_id = $1", [reader]);
  await as(db, reader);
  await raw(db);
});

test('a hidden notice allows neither reading nor writing, not even by id', async (t) => {
  const db = await setup(t);
  await operate(db);
  const q = await write(db, reader);
  const reply = await write(db, writer, '답', q);
  await admin(db);
  await db.query("update platform_notices set source_id='club-flagged' where id=$1", [post]);
  for (const user of [reader, writer, other]) assert.deepEqual(await list(db, user), { open: false });
  await assert.rejects(write(db, other), { message: 'qe_notice_not_found' });
  await assert.rejects(write(db, other, '답', q), { message: 'qe_notice_not_found' });
  await as(db, reader);
  await assert.rejects(db.query('select qe_edit($1,$2)', [q, '고침']), { message: 'qe_not_found' });
  await assert.rejects(db.query('select qe_report($1)', [reply]), { message: 'qe_not_available' });
  await assert.rejects(db.query('select qe_block_author($1)', [reply]), { message: 'qe_not_available' });
  assert.deepEqual(await rows(db, 'select * from qe_list_questions($1)', [post]), []);
});

test('anon and helper functions are refused; tables stay closed', async (t) => {
  const db = await setup(t);
  await as(db, '', 'anon');
  for (const sql of [`select qe_list_comments('${post}')`, `select qe_create_question('${post}','x')`, 'select * from qe_posts']) {
    await assert.rejects(db.query(sql), { code: '42501' });
  }
  await as(db, reader);
  for (const sql of [`select qe_notice_open('${post}')`, `select * from qe_notice_owners('${post}')`,
    `select qe_author_role('${writer}','${post}')`, 'select author_role from qe_posts']) {
    await assert.rejects(db.query(sql), { code: '42501' });
  }
  await as(db);
  await assert.rejects(db.query(`select qe_list_comments('${post}')`), { message: 'qe_unauthenticated' });
});

test('blocking and reporting apply to labelled comments too, and the admin queue can act on them', async (t) => {
  const db = await setup(t);
  const c = await write(db, writer, '광고예요');
  await as(db, reader);
  await db.query('select qe_block_author($1)', [c]);
  assert.deepEqual((await list(db, reader)).comments, []);
  for (const user of [operator, other]) { await as(db, user); await db.query('select qe_report($1)', [c]); }
  await admin(db);
  await db.query('insert into admin_users(user_id) values ($1)', [other]);
  await as(db, other);
  const [row] = await rows(db, 'select kind, post_id, reports from admin_list_reports()');
  assert.deepEqual([row.kind, row.post_id, row.reports], ['question', c, 2]);
  await db.query("select admin_set_hidden('question',$1,true)", [c]);
  assert.deepEqual((await list(db, operator)).comments, []);
  assert.equal((await list(db, writer)).comments[0].hidden, true);
});

test('a new comment on a club post reaches its writer and operators once, without duplicating reply alerts', async (t) => {
  const db = await setup(t);
  await operate(db);
  const device = async (user, suffix) => value(db, `insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
    values ($1,$2,$3,$4,now() - interval '1 day') returning id as value`,
  [user, `https://fcm.googleapis.com/fcm/send/${suffix}`, 'A'.repeat(87), 'A'.repeat(22)]);
  const dW = await device(writer, 'w'); await device(operator, 'o'); await device(reader, 'r'); await device(other, 'x');
  const service = async (sql, args) => { await as(db, '', 'service_role'); return rows(db, sql, args); };
  const candidates = () => service('select * from list_question_reply_push_candidates(20)');
  const claim = async (c) => (await service('select claim_question_reply_push($1,$2,$3) as value', [c.user_id, c.subscription_id, c.question_id]))[0].value;

  const first = await write(db, reader, '첫 댓글');
  await write(db, other, '둘째 댓글');
  let found = await candidates();
  assert.deepEqual(found.map((c) => [c.user_id, c.question_id, c.answer_count]).sort(), [[writer, first, 2], [operator, first, 2]].sort());
  for (const c of found) assert.equal((await claim(c)).kind, 'club_comment');
  assert.deepEqual(await candidates(), []);

  // 글쓴이 댓글에 달린 답글은 '답글' 한 번만, 운영진에게는 새 댓글로.
  const mine = await write(db, writer, '모집 안내');
  await admin(db);
  await db.exec('delete from question_reply_push_history');
  await db.query("update qe_posts set created_at = now() - interval '2 days' where id <> $1", [mine]);
  const reply = await write(db, reader, '질문 있어요', mine);
  found = await candidates();
  const forWriter = found.filter((c) => c.user_id === writer);
  assert.deepEqual(forWriter.map((c) => [c.subscription_id, c.question_id, c.answer_count]), [[dW, mine, 1]]);
  assert.equal((await claim(forWriter[0])).kind, 'reply');
  const forOperator = found.find((c) => c.user_id === operator);
  assert.equal(forOperator.answer_count, 2);   // 모집 안내와 그 답글
  assert.equal(found.some((c) => c.user_id === reader || c.user_id === other), false);
  assert.ok(reply);

  // 알림 끔, 차단, 숨긴 공지는 보내지 않는다.
  await admin(db);
  await db.query('insert into user_preferences(user_id,notify_question_replies) values ($1,false)', [operator]);
  assert.equal((await candidates()).some((c) => c.user_id === operator), false);
  await admin(db);
  await db.exec('delete from user_preferences; delete from question_reply_push_history');
  await db.query('insert into qe_blocks(blocker_id,blocked_id) values ($1,$2)', [operator, reader]);
  assert.equal((await candidates()).find((c) => c.user_id === operator).answer_count, 1);
  await admin(db);
  await db.query("update platform_notices set source_id='club-flagged' where id=$1", [post]);
  assert.deepEqual(await candidates(), []);
});

const post2 = 'club-campus/2';
/** 같은 동아리의 두 번째 모집 글. */
const secondPost = async (db) => {
  await admin(db);
  await db.exec(`insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      values ('${post2}','club-campus','2','패거리 추가 모집','https://example.test/2','2026-12-02',now());
    insert into notice_club_meta(notice_id,club_id,category,origin,origin_post_id)
      select '${post2}', id, 'central', 'submitted', '2' from clubs where name='패거리';`);
};
const bodies = async (db, user, notice = post) => (await list(db, user, notice)).comments.map((c) => c.body).sort();
const block = async (db, user, id) => { await as(db, user); return value(db, 'select qe_block_author($1) as value', [id]); };

test('an ended operator can delete but no longer edit an 운영진 comment, and the label stays', async (t) => {
  const db = await setup(t);
  await operate(db);
  const c = await write(db, operator, '수요일에 모여요');
  await as(db, operator);
  await db.query('select qe_edit($1,$2)', [c, '목요일에 모여요']);
  await admin(db);
  await db.exec('delete from club_operators');
  await as(db, operator);
  await assert.rejects(db.query('select qe_edit($1,$2)', [c, '광고']), { message: 'qe_role_ended' });
  assert.deepEqual((await list(db, reader)).comments.map((x) => [x.body, x.role]), [['목요일에 모여요', 'operator']]);
  await as(db, operator);
  await db.query('select qe_delete($1)', [c]);
  await admin(db);
  // 확인과 수정이 겹칠 때: 자격 행을 잠그고 고친다(PGlite는 연결이 하나라 정의로 확인).
  assert.match(await value(db, "select pg_get_functiondef('qe_edit(uuid,text,int,int,int,boolean)'::regprocedure) as value"), /for share of m, o/);
});

test('leaving the operators never fills an anonymous number gap, and old RPCs never number labelled comments', async (t) => {
  const db = await setup(t);
  await write(db, operator, '예전 익명');            // 익명 1
  await operate(db);
  await write(db, operator, '운영진 댓글');
  await write(db, writer, '글쓴이 댓글');
  await as(db, reader);
  const legacy = await rows(db, 'select body, anon_no from qe_list_questions($1)', [post]);
  assert.deepEqual(legacy.map((r) => [r.body, r.anon_no]), [['예전 익명', 1]]);
  await admin(db);
  await db.exec('delete from club_operators; delete from qe_posts; delete from qe_question_aliases');
  await operate(db);
  await write(db, reader, '먼저 온 익명');           // 익명 1
  await write(db, operator, '운영진으로 처음');       // 번호를 갖지 않는다
  await write(db, other, '나중 익명');               // 익명 2
  await admin(db);
  await db.exec('delete from club_operators');
  await write(db, operator, '그만둔 뒤');             // 새 번호 3 (빈자리를 채우지 않는다)
  assert.deepEqual((await list(db, reader)).comments.map((c) => c.anon_no), [1, null, 2, 3]);
});

test('blocking never links one person across notices or across labelled and anonymous comments', async (t) => {
  const db = await setup(t);
  await secondPost(db);
  // operator: 운영진이 되기 전 익명 댓글(학교 공지·동아리 글), 된 뒤 운영진 댓글 두 글.
  const anonSchool = await write(db, operator, '학교 익명', null, school);
  await write(db, operator, '모집 익명');
  await operate(db);
  const label1 = await write(db, operator, '운영진 1');
  await write(db, operator, '운영진 2', null, post2);
  const a = await block(db, reader, label1);
  assert.deepEqual(await bodies(db, reader), ['모집 익명']);
  assert.deepEqual(await bodies(db, reader, post2), []);       // 같은 동아리의 운영진 댓글
  assert.deepEqual(await bodies(db, reader, school), ['학교 익명']);
  const b = await block(db, reader, anonSchool);
  assert.notEqual(a, b);
  assert.deepEqual(await bodies(db, reader, school), []);
  assert.deepEqual(await bodies(db, reader), ['모집 익명']);     // 익명 차단은 그 공지 안에서만
  await as(db, reader);
  assert.equal((await rows(db, 'select * from qe_list_blocks()')).length, 2);
  await db.query('select qe_unblock($1)', [a]);
  await db.query('select qe_unblock($1)', [b]);

  // 반대로 익명 댓글을 차단해도 운영진 댓글은 그대로다.
  await block(db, reader, anonSchool);
  assert.deepEqual(await bodies(db, reader), ['모집 익명', '운영진 1']);
  assert.deepEqual(await bodies(db, reader, post2), ['운영진 2']);
});

test('the blocked side, replies, reports and alerts use the same block scope', async (t) => {
  const db = await setup(t);
  const mineSchool = await write(db, reader, '내 학교 댓글', null, school);
  const minePost = await write(db, reader, '내 모집 댓글');
  const theirs = await write(db, other, '상대 학교 댓글', null, school);
  await write(db, other, '상대 모집 댓글');
  await block(db, reader, theirs);
  // 차단당한 쪽도 그 공지에서만 안 보인다.
  assert.deepEqual(await bodies(db, other, school), ['상대 학교 댓글']);
  assert.deepEqual(await bodies(db, other), ['내 모집 댓글', '상대 모집 댓글']);
  await assert.rejects(write(db, other, '답', mineSchool, school), { message: 'qe_parent_unavailable' });
  await as(db, other);
  await assert.rejects(db.query('select qe_report($1)', [mineSchool]), { message: 'qe_not_available' });
  await db.query('select qe_report($1)', [minePost]);
  await admin(db);
  await db.query(`insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
    values ($1,'https://fcm.googleapis.com/fcm/send/r',$2,$3,now() - interval '1 day')`, [reader, 'A'.repeat(87), 'A'.repeat(22)]);
  await write(db, other, '모집 답글', minePost);
  await as(db, '', 'service_role');
  assert.equal((await rows(db, 'select * from list_question_reply_push_candidates(20)')).length, 1);
});

const moveClub = async (db) => {
  await admin(db);
  await db.exec(`insert into clubs(name,kind,source_url) values ('다른동아리','central','https://y');
    update notice_club_meta set club_id=(select id from clubs where name='다른동아리') where notice_id='${post}';`);
};
const shown = async (db, user, notice = post) => (await list(db, user, notice)).comments.map((c) => [c.body, c.role, c.anon_no]);

test('a comment keeps the club it was written for: moving the post changes neither label, block scope nor edit right', async (t) => {
  const db = await setup(t);
  await secondPost(db);
  await operate(db);
  const c = await write(db, operator, 'A 안내');
  await write(db, operator, 'A 안내 2', null, post2);
  await block(db, reader, c);
  assert.deepEqual(await shown(db, reader), []);
  await moveClub(db);
  // 새 동아리의 운영진이 돼도 예전 동아리 이름으로 쓴 댓글은 고치지 못한다.
  await db.exec(`reset role; insert into club_operators(club_id,user_id) select id,'${operator}' from clubs where name='다른동아리'`);
  assert.deepEqual(await shown(db, other), [['A 안내', 'former_operator', null]]);
  assert.deepEqual(await shown(db, reader), []);             // 차단은 풀리지 않는다
  assert.deepEqual(await shown(db, reader, post2), []);
  await as(db, operator);
  await assert.rejects(db.query('select qe_edit($1,$2)', [c, '바꿔치기']), { message: 'qe_role_ended' });
  // 새 동아리로 쓴 댓글은 지금 운영진이고, 예전 동아리 차단과 섞이지 않는다.
  await write(db, operator, 'B 안내');
  assert.deepEqual(await shown(db, reader), [['B 안내', 'operator', null]]);
  // 동아리가 지워져도 익명 번호로 바뀌지 않고 차단도 남는다.
  await db.exec("reset role; delete from clubs where name='패거리'");
  assert.deepEqual(await shown(db, other), [['A 안내', 'former_operator', null], ['B 안내', 'operator', null]]);
  assert.deepEqual(await shown(db, reader), [['B 안내', 'operator', null]]);
  await as(db, operator);
  await db.query('select qe_delete($1)', [c]);
});

test('when the post is handed to another account, the earlier 글쓴이 is shown as the former one', async (t) => {
  const db = await setup(t);
  const c = await write(db, writer, '제가 올렸어요');
  await db.exec(`reset role; update club_submissions set submitted_by='${other}' where notice_id='${post}'`);
  await write(db, other, '제가 이어받았어요');
  assert.deepEqual(await shown(db, reader), [['제가 올렸어요', 'former_writer', null], ['제가 이어받았어요', 'writer', null]]);
  await as(db, writer);
  await assert.rejects(db.query('select qe_edit($1,$2)', [c, '바꿈']), { message: 'qe_role_ended' });
  await db.query('select qe_delete($1)', [c]);
});

test('a role is never attached without the screen having said so', async (t) => {
  const db = await setup(t);
  const send = async (user, ...expected) => {
    await admin(db);
    await db.query("update qe_actions set at = at - interval '61 seconds' where user_id = $1", [user]);
    await as(db, user);
    const args = [post, '내용', null, ...expected];
    return db.query(`select qe_create_question(${args.map((_, i) => `$${i + 1}`).join(',')})`, args);
  };
  await send(reader);                      // 옛 웹(인자 없음): 표시 대상이 아니면 그대로
  await assert.rejects(send(writer), { message: 'qe_role_changed' });
  await assert.rejects(send(writer, 'anon'), { message: 'qe_role_changed' });
  await assert.rejects(send(reader, 'operator'), { message: 'qe_role_changed' });
  await operate(db);
  await assert.rejects(send(operator, 'anon'), { message: 'qe_role_changed' });
  await send(operator, 'operator');
  await send(writer, 'writer');
  await admin(db);
  assert.equal(await value(db, "select count(*)::int as value from pg_proc where proname='qe_create_question'"), 1);
});

test('deleting or hiding a comment keeps other people replies under an empty placeholder', async (t) => {
  const db = await setup(t);
  const parent = await write(db, reader, '지울 댓글');
  await write(db, other, '남의 답글', parent);
  const lonely = await write(db, reader, '답글 없는 댓글');
  const reported = await write(db, writer, '숨길 댓글');
  await write(db, other, '숨긴 글의 답글', reported);
  await as(db, reader);
  await db.query('select qe_delete($1)', [parent]);
  await db.query('select qe_delete($1)', [lonely]);
  await admin(db);
  await db.query('update qe_posts set hidden_at=now() where id=$1', [reported]);
  const seen = (await list(db, operator)).comments;
  assert.deepEqual(seen.map((c) => [c.removed ?? null, c.body, c.anon_no, c.role, c.detached]), [
    ['deleted', '', null, null, false], [null, '남의 답글', 2, null, false],
    ['hidden', '', null, null, false], [null, '숨긴 글의 답글', 2, null, false]]);
  assert.equal(seen[1].parent_id, parent);
  await assert.rejects(write(db, operator, '답', parent), { message: 'qe_parent_unavailable' });
  // 30일 뒤: 답글이 있는 자리는 본문과 계정 없이 남고, 답글 없는 것은 지운다.
  await admin(db);
  await db.query("update qe_posts set deleted_at = now() - interval '31 days' where deleted_at is not null");
  await db.query('select qe_purge()');
  assert.deepEqual(await rows(db, 'select user_id, body from qe_posts where id=$1', [parent]), [{ user_id: null, body: '-' }]);
  assert.equal(await value(db, 'select count(*)::int as value from qe_posts where id=$1', [lonely]), 0);
  assert.equal((await list(db, operator)).comments.some((c) => c.body === '남의 답글'), true);
  // 마지막 답글까지 지워지고 30일이 지나면 자리도 없어진다.
  await db.exec("reset role; update qe_posts set deleted_at = now() - interval '31 days' where body = '남의 답글'");
  await db.query('select qe_purge()');
  await db.query('select qe_purge()');
  assert.equal(await value(db, 'select count(*)::int as value from qe_posts where id=$1', [parent]), 0);
});

test('deleting an account scrubs its comments at once and leaves other people replies', async (t) => {
  const db = await setup(t);
  await operate(db);
  const parent = await write(db, operator, '비밀 내용');
  await write(db, other, '남의 답글', parent);
  await write(db, operator, '혼자 쓴 댓글');
  await admin(db);
  await db.query('delete from auth.users where id=$1', [operator]);
  assert.deepEqual((await list(db, reader)).comments.map((c) => [c.body, c.removed ?? null, c.role]), [['', 'deleted', null], ['남의 답글', null, null]]);
  await admin(db);
  assert.equal(await value(db, `select count(*)::int as value from qe_posts where body like '%비밀%' or body like '%혼자%' or user_id='${operator}'`), 0);
  assert.equal(await value(db, 'select count(*)::int as value from qe_posts where author_role is not null or author_club_id is not null'), 0);
});

test('the old review write RPC is closed', async (t) => {
  const db = await setup(t);
  await as(db, reader);
  await assert.rejects(db.query('select qe_create_experience($1, 5)', [school]), { code: '42501' });
});

const addDevice = async (db, user, suffix) => {
  await admin(db);
  await db.query(`insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
    values ($1,$2,$3,$4,now() - interval '30 days')`, [user, `https://fcm.googleapis.com/fcm/send/${suffix}`, 'A'.repeat(87), 'A'.repeat(22)]);
};
const service = async (db, sql, args = []) => { await as(db, '', 'service_role'); return rows(db, sql, args); };

test('new-comment alerts for club owners are limited per device and post, and skip older comments', async (t) => {
  const db = await setup(t);
  await addDevice(db, writer, 'w');
  const candidates = () => service(db, 'select * from list_question_reply_push_candidates(20)');
  const send = async () => {
    const [c] = await candidates();
    if (!c) return 0;
    const [{ value: claim }] = await service(db, 'select claim_question_reply_push($1,$2,$3) as value', [c.user_id, c.subscription_id, c.question_id]);
    await service(db, "select mark_question_reply_push($1,'sent')", [claim.claim_token]);
    return claim.answer_count;
  };
  const passHour = async () => { await admin(db); await db.exec("update question_reply_push_history set updated_at = updated_at - interval '61 minutes'"); };
  const old = await write(db, reader, '배포 전 댓글');
  await admin(db);
  await db.query("update qe_posts set created_at = qe_club_push_since() - interval '1 minute' where id=$1", [old]);
  assert.deepEqual(await candidates(), []);
  await write(db, reader, '1');
  assert.equal(await send(), 1);
  await write(db, reader, '2'); await write(db, other, '3');
  assert.equal(await send(), 0);            // 1시간 안에는 다시 보내지 않는다
  await passHour();
  assert.equal(await send(), 2);            // 그 사이 댓글은 합친다
  for (let i = 0; i < 3; i++) { await passHour(); await write(db, reader, `더 ${i}`); assert.equal(await send(), 1); }
  await passHour();
  await write(db, reader, '여섯 번째');
  assert.equal(await send(), 0);            // 하루 5번까지
});

test('candidates come oldest first', async (t) => {
  const db = await setup(t);
  await secondPost(db);
  await db.query("insert into club_submissions(notice_id,submitted_by,name_key) values ($1,$2,'패거리')", [post2, other]);
  await addDevice(db, writer, 'w');
  await addDevice(db, other, 'x');
  await write(db, reader, '먼저', null, post2);
  await write(db, reader, '나중');
  assert.deepEqual((await service(db, 'select * from list_question_reply_push_candidates(1)')).map((c) => c.user_id), [other]);
  await admin(db);
  assert.match(await value(db, "select pg_get_functiondef('list_question_reply_push_candidates(integer,timestamptz)'::regprocedure) as value"), /min\(a\.created_at\)/);
});

test('contact details are caught after NFKC, including addresses without a scheme', async (t) => {
  const db = await setup(t);
  for (const bad of ['open.kakao.com/o/abc123 로 오세요', 'bit.ly/x1', 'naver.com 에서', 'forms.gle/abcd', '０１０－１２３４－５６７８', '010１２３４5678', 'ｗｗｗ．example', 'ａｂｃ＠ｎａｖｅｒ．ｃｏｍ']) {
    await assert.rejects(write(db, reader, bad), { message: 'qe_unsafe_text' }, bad);
  }
  for (const fine of ['Node.js 스터디인가요?', 'ASP.NET 써요', '학점 3.5 이상인가요', '2026.12.24까지예요', '파일은 .hwp/.pdf 중 뭐예요', '１０시에 모여요', 'e.g. 회비']) {
    await write(db, reader, fine);
  }
});

test('the block list says where each block applies without naming the author', async (t) => {
  const db = await setup(t);
  await operate(db);
  const anon = await write(db, other, '학교 댓글', null, school);
  const label = await write(db, operator, '운영진 댓글');
  await block(db, reader, anon);
  await block(db, reader, label);
  await as(db, reader);
  const found = await rows(db, 'select * from qe_list_blocks()');
  assert.deepEqual(found.map((r) => r.label).sort(), ['패거리', '학교 공지']);
  assert.deepEqual(Object.keys(found[0]).sort(), ['created_at', 'id', 'label']);
});
