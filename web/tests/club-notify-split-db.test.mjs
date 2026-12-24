import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';
import { installStorageFixture } from './storage-fixture.mjs';

// 동아리 모집 알림은 성균관대 공지 알림과 따로 켜고 끈다. 떼어 내기 전의 글이 새로 나가지는 않는다.
const migration = '20261224300000_club_notify_split.sql';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [schoolOff, writer] = [1, 2].map(id);

test('club alerts follow their own switch even when school notices are off, without a backlog', async () => {
  const db = new PGlite();
  try {
    await installStorageFixture(db);
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated; create schema extensions;
      insert into auth.users values ('${schoolOff}','o@x.kr'),('${writer}','w@x.kr');`);
    const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
    for (const name of names.filter((n) => n < migration)) await db.exec(await readFile(new URL(name, dir), 'utf8'));
    await db.exec(`insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
        values ('${schoolOff}','https://fcm.googleapis.com/fcm/send/o','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '3 days');
      update public.user_source_subscriptions set notifications_enabled = true, created_at = now() - interval '3 days' where user_id = '${schoolOff}' and source_id = 'club-campus';
      insert into public.user_preferences(user_id, notify_school_notices) values ('${schoolOff}', false)
        on conflict (user_id) do update set notify_school_notices = false;`);
    const submit = async (name) => {
      await db.exec(`set role authenticated; set request.jwt.claim.sub = '${writer}'`);
      try { return (await db.query("select public.club_submit_recruitment($1,'central',null,true,null,null,null) id", [name])).rows[0].id; }
      finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
    };
    const pushes = async () => {
      await db.exec('set role service_role');
      try { return (await db.query('select notice_id from public.list_notice_push_candidates(100)')).rows.map((r) => r.notice_id); }
      finally { await db.exec('reset role'); }
    };
    await submit('예전동아리');
    assert.deepEqual(await pushes(), [], '떼어 내기 전에는 성균관대 공지 스위치에 막힌다');
    await db.exec(await readFile(new URL(migration, dir), 'utf8'));
    await db.exec(await readFile(new URL(migration, dir), 'utf8')); // 다시 실행해도 기준 시각은 그대로
    for (const name of names.filter((n) => n > migration)) await db.exec(await readFile(new URL(name, dir), 'utf8'));
    await autoApprove(db);
    assert.deepEqual(await pushes(), []);
    const fresh = await submit('새동아리');
    assert.deepEqual(await pushes(), [fresh]);
    await db.exec(`update public.user_source_subscriptions set notifications_enabled = false where user_id = '${schoolOff}' and source_id = 'club-campus'`);
    assert.deepEqual(await pushes(), [], '동아리 스위치를 끄면 오지 않는다');
  } finally { await db.close(); }
});
