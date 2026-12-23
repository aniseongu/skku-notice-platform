import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('login media migration: private bucket and shared authenticated read, service-only writes', async (t) => {
  const db = new PGlite();
  const sql = await readFile(new URL('../../supabase/migrations/20261214100000_login_board_media.sql', import.meta.url), 'utf8');
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema storage;
      create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
      create table storage.objects(id int primary key, bucket_id text, name text, version text);
      alter table storage.objects enable row level security;
      grant usage on schema storage to anon, authenticated, service_role;
      grant select, insert, update, delete on storage.objects to anon, authenticated;
      insert into storage.objects values (1,'login-board-media','one'), (2,'other','two');`);
    await db.exec(sql);
    await db.exec(sql);
    assert.deepEqual((await db.query('select public, file_size_limit::int from storage.buckets')).rows,
      [{ public: false, file_size_limit: 10485760 }]);
    await db.exec(`set role service_role;
      insert into public.platform_notice_media(notice_id,source_url,storage_path,kind,file_name,mime,size_bytes)
      values ('sce-notice/1','https://sce.skku.edu/a','hash.pdf','file','a.pdf','application/pdf',5);
      reset role;`);

    await t.test('anon cannot read table or bucket contents', async () => {
      await db.exec('set role anon');
      await assert.rejects(db.query('select * from public.platform_notice_media'), /permission denied/);
      assert.equal((await db.query('select * from storage.objects')).rows.length, 0);
      await db.exec('reset role');
    });
    await t.test('authenticated users read shared media and only this storage bucket', async () => {
      await db.exec('set role authenticated');
      assert.equal((await db.query('select * from public.platform_notice_media')).rows.length, 1);
      assert.deepEqual((await db.query('select id from storage.objects')).rows, [{ id: 1 }]);
      for (const sql of [
        "insert into public.platform_notice_media(notice_id) values ('bad')",
        "update public.platform_notice_media set file_name='bad'",
        'delete from public.platform_notice_media',
      ]) await assert.rejects(db.exec(sql), /permission denied/);
      await assert.rejects(db.exec("insert into storage.objects values (3,'login-board-media','bad')"), /row-level security/);
      assert.equal((await db.query("delete from storage.objects returning id")).rows.length, 0);
      assert.equal((await db.query("update storage.objects set name='bad' returning id")).rows.length, 0);
      await db.exec('reset role');
    });
    await t.test('RLS enabled; both new policies are SELECT-only, authenticated-only', async () => {
      const policies = (await db.query(`select schemaname, tablename, cmd, roles::text
        from pg_policies where policyname='login_board_media_read' order by schemaname`)).rows;
      assert.deepEqual(policies, [
        { schemaname: 'public', tablename: 'platform_notice_media', cmd: 'SELECT', roles: '{authenticated}' },
        { schemaname: 'storage', tablename: 'objects', cmd: 'SELECT', roles: '{authenticated}' },
      ]);
      assert.equal((await db.query("select relrowsecurity from pg_class where oid='public.platform_notice_media'::regclass")).rows[0].relrowsecurity, true);
      // Even if a future grant is too broad, no client write RLS policy exists.
      await db.exec('grant insert, update, delete on public.platform_notice_media to authenticated; set role authenticated');
      await assert.rejects(db.exec(`insert into public.platform_notice_media
        select 'sce-notice/2',source_url,storage_path,kind,file_name,mime,size_bytes,created_at from public.platform_notice_media`), /row-level security/);
      assert.equal((await db.query('delete from public.platform_notice_media returning notice_id')).rows.length, 0);
      assert.equal((await db.query("update public.platform_notice_media set file_name='bad' returning notice_id")).rows.length, 0);
      await db.exec('reset role');
    });
    await t.test('kind and byte limits reject invalid service writes', async () => {
      for (const [kind, size] of [['html', 1], ['file', 0], ['file', 10485761]]) {
        await assert.rejects(db.query(`insert into public.platform_notice_media
          (notice_id,source_url,storage_path,kind,file_name,mime,size_bytes)
          values ('other','other','other',$1,'a','b',$2)`, [kind, size]), /check constraint/);
      }
    });
  } finally { await db.close(); }
});
