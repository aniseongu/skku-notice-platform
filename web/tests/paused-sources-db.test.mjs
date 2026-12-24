// 일부러 멈춘 출처는 관리자 "수집 느림"에 나오지 않고, 다시 켜면 나온다. 모든 migration을 순서대로 적용한다.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const admin = '00000000-0000-0000-0000-000000000009';
const FILE = '20261223500000_paused_sources.sql';

test('paused sources are not reported as late, others still are', async () => {
  const db = new PGlite();
  try {
    await installStorageFixture(db);
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${admin}', 'a@x.kr');`);
    const files = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
    const apply = async (list) => { for (const n of list) await db.exec(await readFile(new URL(n, dir), 'utf8')); };
    await apply(files.filter((n) => n < FILE));
    await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
      insert into public.platform_sources(id, name, url, external) values
        ('jasoseol-intern', '자소설닷컴', 'https://jasoseol.com/recruit', true), ('linkareer-intern', '링커리어', 'https://linkareer.com/list/intern', true)
      on conflict (id) do nothing;
      update public.platform_sources set last_success_at = null where id in ('jasoseol-intern', 'linkareer-intern');`);
    const late = async () => {
      await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}'`);
      try {
        const { rows } = await db.query("select public.admin_ops_status() -> 'stale_sources' as v");
        return rows[0].v.map((s) => s.id).filter((id) => /intern$/.test(id)).sort();
      } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
    };
    assert.deepEqual(await late(), ['jasoseol-intern', 'linkareer-intern']);
    await apply(files.filter((n) => n >= FILE));
    assert.deepEqual(await late(), ['linkareer-intern'], '멈춘 출처만 빠지고 진짜 늦은 출처는 남는다');
    await db.exec("update public.platform_sources set paused = false where id = 'jasoseol-intern'");
    assert.deepEqual(await late(), ['jasoseol-intern', 'linkareer-intern'], '다시 켜면 경고도 돌아온다');
  } finally { await db.close(); }
});
