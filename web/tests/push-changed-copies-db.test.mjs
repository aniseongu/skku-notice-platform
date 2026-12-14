import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 수정됨 알림도 대표 글만 알린다(20261130110000). 사본에 대표 글 판정이 복사돼도 사본이 고쳐졌다고 알리지 않는다.
const user = '00000000-0000-0000-0000-000000000001';
const body = '글로벌 IT전문가와의 만남 행사 안내입니다. 신청 기간과 장소를 확인하세요. '.repeat(6);

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${user}');`);
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into platform_sources(id,name,url,external) values ('rep','대표','https://www.skku.edu/a',false), ('copy','사본','https://sw.skku.edu/b',false);
    insert into user_source_subscriptions(user_id,source_id,created_at) values ('${user}','rep',now()-interval '20 days'), ('${user}','copy',now()-interval '20 days');
    insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
      values ('${user}','https://fcm.googleapis.com/fcm/send/test','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '20 days');
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body) values
      ('rep/1','rep','1','[행사] 글로벌 IT전문가와 킹고인의 만남','https://www.skku.edu/a?articleNo=1',current_date-11,now()-interval '11 days','${body}'),
      ('copy/1','copy','1','[행사] 글로벌 IT전문가와 킹고인의 만남','https://sw.skku.edu/b?articleNo=1',current_date-11,now()-interval '11 days'+interval '1 hour','${body}');
    insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${user}','rep/1','relevant','관련 있어요','m'), ('${user}','copy/1','relevant','관련 있어요','m');`);
  return db;
}
const candidates = async (db) => {
  await db.exec('set role service_role');
  const r = (await db.query('select notice_id, kind from public.list_notice_push_candidates(50)')).rows;
  await db.exec('reset role');
  return r.map((x) => `${x.kind}:${x.notice_id}`).sort();
};
const edit = (db, id) => db.query(`update platform_notices set changed_at=now(), change_kind='본문' where id=$1`, [id]);

test('a changed duplicate copy is not alerted, the changed representative still is', async () => {
  const db = await setup();
  try {
    const keys = (await db.query(`select id, dup_key from platform_notices order by id`)).rows;
    assert.ok(keys.every((r) => r.dup_key) && keys[0].dup_key === keys[1].dup_key, 'the two notices are the same notice');
    assert.deepEqual(await candidates(db), []);
    await edit(db, 'copy/1');
    assert.deepEqual(await candidates(db), [], 'the copy changed: no 수정됨 alert even with a relevant (copied) verdict');
    await edit(db, 'rep/1');
    assert.deepEqual(await candidates(db), ['changed:rep/1'], 'the representative changed: alerted as before');
    await db.exec(`insert into user_notice_states(user_id,notice_id,is_saved) values ('${user}','copy/1',true)`);
    assert.deepEqual(await candidates(db), ['changed:copy/1', 'changed:rep/1'], 'a copy the user saved still gets its 수정됨 alert');
  } finally { await db.close(); }
});
