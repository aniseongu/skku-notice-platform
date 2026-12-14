import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 그림 읽기가 영구 실패한 공지는 본문이 비어도 판정 대기열에 들어간다(20261201110000).
const A = '00000000-0000-0000-0000-00000000000a';
const long = 'x'.repeat(60);

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${A}');`);
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into platform_sources(id,name,url,external) values ('ext','외부','https://jasoseol.com/list',true);
    insert into user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at) values ('${A}','groq','${long}','abcd','llama-3.1-8b-instant',now()-interval '2 days');
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body,fetched_at,images)
    values ('ext/1','ext','1','경영지원본부 수시채용','https://jasoseol.com/recruit/1',current_date,now()-interval '3 hours','',now()-interval '3 hours','["https://a/big.webp","https://a/logo.png"]'::jsonb);`);
  return db;
}
const img = (db, url, status, at) => db.query(
  `insert into platform_notice_images(notice_id,image_url,status,last_attempt_at) values ('ext/1',$1,$2,$3::timestamptz)`, [url, status, at]);
const pending = async (db) => {
  await db.exec('set role service_role');
  const rows = (await db.query(`select notice_id from public.list_byok_pending('${A}')`)).rows;
  const [{ w }] = (await db.query(`select public.notice_ai_waiting('${A}','ext/1') as w`)).rows;
  await db.exec('reset role');
  return { queued: rows.length === 1, waiting: w };
};

test('temporary failure keeps waiting, permanent failure releases the notice to title-only judgment', async () => {
  const db = await setup();
  try {
    await img(db, 'https://a/big.webp', 'failed', new Date().toISOString());
    await img(db, 'https://a/logo.png', 'failed', '9999-12-31T23:59:59Z');
    assert.deepEqual(await pending(db), { queued: false, waiting: true });    // 일시 실패 하나가 남아 아직 대기열 밖이지만 AI 확인 전으로 본다
    await db.exec(`update platform_notice_images set last_attempt_at = '9999-12-31T23:59:59Z'`);
    assert.deepEqual(await pending(db), { queued: true, waiting: true });     // 모두 영구 실패 → 제목만으로 판정
  } finally { await db.close(); }
});
