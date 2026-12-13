import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = ['20261107030000_public_notices.sql', '20261107050000_user_notice_states.sql', '20261107051000_notice_state_operations.sql', '20261212200000_read_change_version.sql', '20261213120000_saved_no_stale_revive.sql', '20261213130000_read_no_stale_revive.sql', '20261213140000_offline_replay_guard.sql', '20261213150000_saved_version.sql'];

test('offline replays cannot override newer changes made on another device', async (t) => {
  const db = new PGlite();
  const a = '00000000-0000-0000-0000-000000000001';
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated;
      insert into auth.users values ('${a}');`);
    for (const name of MIGRATIONS) await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
    await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
      insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || n, 'school', n::text, '공지', 'https://www.skku.edu/notice', '2026-11-01', now() from generate_series(1,5) n;`);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${a}'`);
    const row = async (id) => (await db.query('select is_saved, saved_removed_at, read_at, read_rev from user_notice_states where notice_id=$1', [id])).rows[0];
    const rpc = async (sql) => (await db.query(sql)).rows[0];

    await t.test('a stale offline save (older than the removal) is dropped; a newer one applies', async () => {
      await db.exec("select public.set_notice_saved_v2('school/1', true)");
      await db.exec("select public.set_notice_saved_v2('school/1', false)");   // 다른 기기에서 해제
      await db.exec("select public.set_notice_saved_v2('school/1', true, now() - interval '3 days')");   // 3일 전 오프라인 저장 재생
      assert.equal((await row('school/1')).is_saved, false, 'the newer removal wins');
      await db.exec("select public.set_notice_saved_v2('school/1', true, now() + interval '1 second')");   // 해제 뒤에 한 저장
      assert.equal((await row('school/1')).is_saved, true);
    });
    await t.test('clock skew of up to a minute still saves, and omitting the time behaves as before', async () => {
      await db.exec("select public.set_notice_saved_v2('school/2', true)");
      await db.exec("select public.set_notice_saved_v2('school/2', false)");
      await db.exec("select public.set_notice_saved_v2('school/2', true, now() - interval '30 seconds')");
      assert.equal((await row('school/2')).is_saved, true, 'within the skew allowance');
      await db.exec("select public.set_notice_saved_v2('school/2', false)");
      await db.exec("select public.set_notice_saved_v2('school/2', true)");   // 인자 없음: 사용자가 바로 다시 저장
      assert.equal((await row('school/2')).is_saved, true);
    });
    await t.test('a stale offline read does not override a newer unread; the applied call returns the new version', async () => {
      const first = await rpc("select public.set_notice_read_v2('school/3', true, 0) as rev");
      assert.equal(Number(first.rev), 1);
      const second = await rpc("select public.set_notice_read_v2('school/3', false, 1) as rev");   // 다른 기기가 본 버전 1에서 읽지 않음
      assert.equal(Number(second.rev), 2);
      const stale = await rpc("select public.set_notice_read_v2('school/3', true, 1) as rev");   // 버전 1만 본 기기의 낡은 읽음 재생
      assert.equal(stale.rev, null, 'skipped');
      assert.equal((await row('school/3')).read_at, null);
      assert.equal(Number((await row('school/3')).read_rev), 2);
      const fresh = await rpc("select public.set_notice_read_v2('school/3', true, 2) as rev");   // 최신을 본 기기의 읽음은 적용
      assert.equal(Number(fresh.rev), 3);
      assert.ok((await row('school/3')).read_at);
    });
    await t.test('an unknown observation (0) loses to any server version, a missing row or no argument applies', async () => {
      await db.exec("select public.set_notice_read_v2('school/4', false)");   // 서버 버전 1
      assert.equal((await rpc("select public.set_notice_read_v2('school/4', true, 0) as rev")).rev, null);
      assert.equal(Number((await rpc("select public.set_notice_read_v2('school/5', true, 0) as rev")).rev), 1, 'no row yet');
      assert.equal(Number((await rpc("select public.set_notice_read_v2('school/4', true) as rev")).rev), 2, 'no expectation: unconditional');
    });
    await t.test('permissions: anon denied, authenticated only, invoker', async () => {
      await db.exec('reset role');
      for (const sig of ['set_notice_saved_v2(text,boolean,timestamptz,bigint)', 'set_notice_read_v2(text,boolean,bigint)']) {
        const r = (await db.query(`select prosecdef, has_function_privilege('anon', '${sig}', 'execute') anon, has_function_privilege('authenticated', '${sig}', 'execute') auth from pg_proc where oid='public.${sig}'::regprocedure`)).rows[0];
        assert.deepEqual([r.prosecdef, r.anon, r.auth], [false, false, true], sig);
      }
    });
  } finally { await db.close(); }
});
