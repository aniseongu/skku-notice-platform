import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 서버 워커가 후보를 고를 때 본문·표 전체 대신 쓰는 함수(20261217110000)가 예전 조회와 같은 결과를 내는지.
test('worker egress functions return the same picks as the old heavy reads', async () => {
  const db = new PGlite();
  const u = '00000000-0000-0000-0000-000000000001';
  const v = '00000000-0000-0000-0000-000000000002';
  const sql = (name) => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table platform_notices (id text primary key, source_id text not null, title text not null,
        posted_on date not null default current_date, first_seen timestamptz not null default now(), body text,
        images jsonb not null default '[]', fetched_at timestamptz, deadline timestamptz,
        recheck_failed_at timestamptz, source_gone_at timestamptz);
      create table user_notice_states (user_id uuid, notice_id text, is_saved boolean not null default false);
      create table user_notice_judgments (user_id uuid, notice_id text, verdict text);
      create table user_source_subscriptions (user_id uuid, source_id text);
      create function public.dup_loser(p_id text, p_user uuid default null) returns boolean language sql as
        $$ select p_id = 'school/dup' $$;`);
    const migration = await sql('20261217110000_worker_egress.sql');
    await db.exec(migration);
    await db.exec(migration);   // 멱등
    await db.exec(`insert into platform_notices (id, source_id, title, posted_on, body, images, fetched_at, deadline, recheck_failed_at, source_gone_at) values
      ('school/old1','school','a', current_date - 10, '내용', '[]', now() - interval '3 days', null, null, null),
      ('school/old2','school','b', current_date - 9, '내용', '[]', now() - interval '5 days', null, now() - interval '1 day', null),
      ('school/gone','school','c', current_date - 8, '내용', '[]', now() - interval '6 days', null, null, now()),
      ('school/past','school','d', current_date - 7, '내용', '[]', now() - interval '6 days', now() - interval '1 day', null, null),
      ('school/nofetch','school','e', current_date - 6, '내용', '[]', null, null, null, null),
      ('other/x','other','f', current_date - 5, '내용', '[]', now() - interval '6 days', null, null, null),
      ('school/img','school','안내', current_date, '---', '["https://a/1.png"]', now(), null, null, null),
      ('school/text','school','안내', current_date - 1, '읽을 글자가 충분히 있어요', '["https://a/2.png"]', now() - interval '1 hour', null, null, null),
      ('school/dup','school','중복', current_date - 2, '글', '[]', null, null, null, null);
      insert into user_notice_states values ('${u}','school/old1',true), ('${u}','school/old2',false), ('${u}','school/gone',true),
        ('${u}','school/past',true), ('${u}','school/nofetch',true), ('${u}','other/x',true);
      insert into user_notice_judgments values ('${u}','school/old2','maybe'), ('${v}','school/old1','not_relevant');
      insert into user_source_subscriptions values ('${u}','a'), ('${v}','a'), ('${v}','b');`);
    const col = async (q, args = []) => (await db.query(q, args)).rows.map((r) => Object.values(r)[0]);

    // 중요한 글 판정: 저장했거나 관련 있음·확인 필요 판정.
    assert.deepEqual((await col(`select * from recheck_important_ids(array['school/old1','school/old2','school/img'])`)).sort(),
      ['school/old1', 'school/old2']);
    // 다시 읽을 수 있는 중요한 글만, 오래 안 본 것부터(old2는 최근 실패라 old1보다 뒤). 제외·마감 지남·본문 없음·다른 게시판은 뺀다.
    assert.deepEqual(await col(`select * from recheck_important_due(array['school'], now(), 200)`),
      ['school/old1', 'school/old2']);
    assert.deepEqual(await col(`select * from recheck_important_due(array['school'], now(), 1)`), ['school/old1']);
    // 이미 가진 글은 SQL에서 빼서 한도(200)가 새 글로 채워진다. null 원소가 섞여도 빼기는 그대로다.
    assert.deepEqual(await col(`select * from recheck_important_due(array['school'], now(), 1, array['school/old1', null])`), ['school/old2']);

    // OCR 후보: 본문은 돌려주지 않고 읽을 글자 여부만. 두 목록의 합(중복 없음).
    const rows = (await db.query('select * from ocr_discover_notices(100)')).rows;
    assert.ok(!('body' in rows[0]));
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.readable]));
    assert.equal(byId['school/img'], false);      // 줄표뿐인 본문
    assert.equal(byId['school/text'], true);
    assert.equal(rows.length, new Set(rows.map((r) => r.id)).size);
    assert.equal((await db.query('select count(*)::int n from ocr_discover_notices(2)')).rows[0].n >= 2, true);

    assert.deepEqual(await col(`select * from dup_losers(array['school/dup','school/img'])`), ['school/dup']);
    assert.deepEqual((await col(`select * from subscribed_source_ids(array['${v}']::uuid[])`)), ['a']);
    assert.deepEqual((await col(`select * from subscribed_source_ids('{}')`)).sort(), ['a', 'b']);
    // 휴면 목록에 null이 섞여도 구독을 모두 지우지 않는다.
    assert.deepEqual((await col(`select * from subscribed_source_ids(array['${v}', null]::uuid[])`)), ['a']);

    for (const [fn, args] of [['recheck_important_ids', 'text[]'], ['dup_losers', 'text[]'], ['subscribed_source_ids', 'uuid[]'],
      ['ocr_discover_notices', 'integer'], ['recheck_important_due', 'text[], timestamptz, integer, text[]']]) {
      const priv = (await db.query(`select has_function_privilege('anon', '${fn}(${args})', 'execute') a,
        has_function_privilege('authenticated', '${fn}(${args})', 'execute') b,
        has_function_privilege('service_role', '${fn}(${args})', 'execute') c`)).rows[0];
      assert.deepEqual(priv, { a: false, b: false, c: true }, fn);
    }
  } finally {
    await db.close();
  }
});
