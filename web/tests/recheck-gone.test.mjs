import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('recheck exclusion preserves archived notices and a later body success clears only 5xx exclusion', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key, last_sign_in_at timestamptz, deleted_at timestamptz);
    create table auth.sessions(user_id uuid, refreshed_at timestamp, updated_at timestamptz, created_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);
  const migrations = new URL('../../supabase/migrations/', import.meta.url);
  const target = '20261206060000_recheck_gone.sql';
  const readMigration = name => readFile(new URL(name, migrations), 'utf8');
  for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql') && name < target).sort()) {
    await db.exec(await readMigration(name));
  }
  await db.exec(`
    insert into public.platform_sources(id, name, url) values ('school', 'School', 'https://school.skku.edu/board.do');
    insert into public.platform_notices(id, source_id, article_no, title, url, posted_on, first_seen, fetched_at, body)
    select 'school/' || n, 'school', n, 'Title', 'https://school.skku.edu/board.do?articleNo=' || n,
      current_date, now() - interval '4 days', now() - interval '4 days', 'Archived body'
    from (values ('1'), ('2'), ('3')) v(n);
  `);
  const migration = await readMigration(target);
  await db.exec(migration);

  const read = async () => (await db.query(`
    select id, body, recheck_failed_at is not null as failed, recheck_5xx_since is not null as streak,
      recheck_5xx_count as count, source_gone_at is not null as gone
    from public.platform_notices order by id
  `)).rows;
  const initial = await read();
  assert.deepEqual(initial, ['1', '2', '3'].map(n => ({
    id: `school/${n}`, body: 'Archived body', failed: false, streak: false, count: 0, gone: false,
  })));
  await db.exec(`
    set role service_role;
    update public.platform_notices set recheck_failed_at = now(), source_gone_at = now()
    where id = 'school/1';
    update public.platform_notices set recheck_failed_at = now(), source_gone_at = now(),
      recheck_5xx_count = 3, recheck_5xx_since = now() - interval '1 day'
    where id = 'school/2';
    update public.platform_notices set fetched_at = null where id = 'school/2';
    reset role;
  `);
  await db.exec(migration);
  await db.exec('set role authenticated');
  assert.deepEqual(await read(), [
    { ...initial[0], failed: true, gone: true },
    { ...initial[1], failed: true, streak: true, count: 3, gone: true },
    initial[2],
  ]);
  await assert.rejects(db.exec('update public.platform_notices set source_gone_at = null'), { code: '42501' });
  await db.exec(`
    reset role;
    set role service_role;
    insert into public.platform_notices (id, source_id, article_no, title, url, posted_on, first_seen, fetched_at)
    select id, source_id, article_no, title, url, posted_on, first_seen, now()
    from public.platform_notices where id in ('school/1', 'school/2')
    on conflict (id) do update set fetched_at = excluded.fetched_at;
  `);
  assert.deepEqual(await read(), [{ ...initial[0], gone: true }, initial[1], initial[2]]);
  const { rows } = await db.query('select id from public.platform_notices where source_gone_at is null order by id');
  assert.deepEqual(rows.map(({ id }) => id), ['school/2', 'school/3']);
});
