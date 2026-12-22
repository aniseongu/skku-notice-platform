import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 동아리 모집 글은 기존 공지 표(platform_notices)에 club 출처로 담긴다. 이 시험은 모든 이전 migration 위에 적용해
// RLS·구독 기본값·공개 경로·AI 대기열 제외가 실제 함수 정의에서 지켜지는지 확인한다.
const migration = '20261222100000_club_recruit.sql';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const [u1, u2] = ['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002'];
const english = 'Internship program announcement for software engineers. Please apply before the deadline. '.repeat(3);
const korean = '인턴 모집 안내입니다. 신청 기간과 제출 서류를 확인하세요. 문의는 사무실로 연락하세요. '.repeat(3);

async function build() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
    create table storage.objects(id int primary key, bucket_id text, name text);
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated, service_role;
    insert into auth.users values ('${u1}'), ('${u2}');
  `);
  const files = (await readdir(dir)).filter((n) => n.endsWith('.sql') && n < migration).sort();
  for (const f of files) await db.exec(await readFile(new URL(f, dir), 'utf8'));
  await db.exec(`
    insert into public.platform_sources(id,name,url,external) values ('school','학교','https://www.skku.edu/a',false);
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body,deadline,images) values
      ('school/1','school','1','[인턴] 동아리 신입 부원 모집','https://www.skku.edu/a/1','2026-12-20',now()-interval '30 hours',now(),'${korean}',null,'[]'),
      ('school/2','school','2','[인턴] 하계 인턴 모집','https://www.skku.edu/a/2','2026-12-20',now()-interval '3 hours',now(),'${korean}',now()+interval '20 days','[]'),
      ('school/3','school','3','Internship program for software engineers','https://www.skku.edu/a/3','2026-12-20',now()-interval '30 hours',now(),'${english}',null,'[]');
    insert into public.user_source_subscriptions(user_id,source_id) values ('${u1}','school');
    insert into public.user_byok_keys(user_id,ciphertext,key_hint,model,used_on,used_today) values
      ('${u1}',repeat('x',60),'abcd','gemini-2.5-flash',current_date,0);
    insert into public.user_profiles(user_id,programs,onboarded_at,updated_at,university_3p_internship_selected,dept_internship_done,university_3p_internship_done) values
      ('${u1}','[{"college":"경영대학","department":"경영학과"}]',now()-interval '20 days',now()-interval '1 days',true,null,false);
  `);
  await db.exec(await readFile(new URL(migration, dir), 'utf8'));
  return db;
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const asService = async (db, fn) => { await db.exec('set role service_role'); try { return await fn(); } finally { await db.exec('reset role'); } };
const asUser = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};

test('club migration: sources, defaults, RLS, writes, public paths and AI queues', async (t) => {
  const db = await build();
  try {
    await db.exec((await readFile(new URL(migration, dir), 'utf8')).replace(/^begin;|commit;$/gm, '')); // 두 번 적용해도 된다

    await t.test('three club sources; existing users follow club-campus with push off, nothing else', async () => {
      const src = await rows(db, "select id, club, external, coop from public.platform_sources where club order by id");
      assert.deepEqual(src.map((s) => s.id), ['club-campus', 'club-federation', 'club-flagged']);
      assert.ok(src.every((s) => s.club && !s.external && !s.coop));
      const subs = await rows(db, "select user_id, source_id, notifications_enabled from public.user_source_subscriptions where source_id like 'club-%' order by user_id");
      assert.deepEqual(subs, [{ user_id: u1, source_id: 'club-campus', notifications_enabled: false },
        { user_id: u2, source_id: 'club-campus', notifications_enabled: false }]);
      assert.equal((await rows(db, "select count(*)::int n from public.user_source_subscriptions where user_id=$1 and source_id='school'", [u1]))[0].n, 1);
    });

    await t.test('users can follow federation but never club-flagged', async () => {
      await asUser(db, u1, async () => {
        await db.exec("insert into public.user_source_subscriptions(user_id,source_id) values ('" + u1 + "','club-federation')");
        await assert.rejects(db.exec("insert into public.user_source_subscriptions(user_id,source_id) values ('" + u1 + "','club-flagged')"), /row-level security/);
        await assert.rejects(db.exec("update public.user_source_subscriptions set source_id='club-flagged' where source_id='club-federation'"), /row-level security/);
        await db.exec("delete from public.user_source_subscriptions where source_id='club-federation'");
      });
    });

    const post = (over) => ({ origin: 'linkareer', origin_post_id: '1', article_no: '1', title: '[A] 연합 동아리 부원 모집',
      url: 'https://linkareer.com/activity/1', posted_on: '2026-12-20', starts_on: '2026-12-20', deadline: null,
      always_open: false, club_id: null, category: 'federation', flagged: null, apply_url: 'https://linkareer.com/activity/1',
      body: '모집 기간 12.20~12.31 · 링커리어에서 지원', ...over });
    const save = (list) => asService(db, () => db.query('select public.club_upsert_posts($1::jsonb) n', [JSON.stringify(list)]));

    await t.test('club_upsert_posts routes by category and flag, mirrors deadline and labels', async () => {
      await save([
        post({ origin_post_id: '1', article_no: '1', deadline: '2026-12-31T14:59:00+00:00' }),
        post({ origin_post_id: '2', article_no: '2', category: 'unknown', title: '교내 보드게임 동아리' }),
        post({ origin_post_id: '3', article_no: '3', category: 'central', title: '중앙동아리 모집' }),
        post({ origin_post_id: '4', article_no: '4', category: 'unknown', flagged: 'religion', title: '기독교 동아리' }),
        post({ origin_post_id: 'x', article_no: 'bad', title: '번호 오류' }),
      ]);
      const got = await rows(db, "select n.id, n.source_id, n.category, n.deadline is not null as has_deadline, n.body, m.category as mc, m.flagged, m.origin from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id where n.source_id like 'club-%' order by n.id");
      assert.deepEqual(got.map((g) => [g.id, g.category]), [
        ['club-campus/2', '동아리'], ['club-campus/3', '중앙동아리'], ['club-federation/1', '연합 동아리'], ['club-flagged/4', '동아리']]);
      assert.equal(got.find((g) => g.id === 'club-federation/1').has_deadline, true);
      assert.ok(got.every((g) => g.origin === 'linkareer' && g.body.length < 300));
      assert.equal(got.find((g) => g.id === 'club-flagged/4').flagged, 'religion');
      // 같은 글을 다시 모아도 늘지 않는다. 분류가 바뀌어 출처가 옮겨 가면 예전 행은 지워진다.
      await save([post({ origin_post_id: '2', article_no: '2', category: 'federation', title: '교내 보드게임 동아리' })]);
      const ids = (await rows(db, "select id from public.platform_notices where source_id like 'club-%' order by id")).map((r) => r.id);
      assert.deepEqual(ids, ['club-campus/3', 'club-federation/1', 'club-federation/2', 'club-flagged/4']);
      await assert.rejects(db.query("insert into public.notice_club_meta(notice_id,origin,origin_post_id) values ('school/2','linkareer','1')"), /permission denied|duplicate key/);
    });

    await t.test('school notices get meta only; an existing deadline is not overwritten', async () => {
      const meta = (id, over = {}) => ({ origin: 'school_notice', notice_id: id, category: 'central', flagged: null, club_id: null,
        apply_url: `https://www.skku.edu/a/${id.slice(-1)}`, starts_on: '2026-12-20', deadline: '2027-01-05T14:59:00+00:00', always_open: false, ...over });
      await save([meta('school/1'), meta('school/2'), meta('school/none')]);
      const before = await rows(db, "select id, deadline, category, title from public.platform_notices where id in ('school/1','school/2') order by id");
      assert.ok(before[0].deadline && before[0].category === null && before[0].title.startsWith('[인턴]'));   // 비어 있던 마감만 채운다, 분류·제목은 그대로
      const kept = (await rows(db, "select (deadline > now() + interval '19 days' and deadline < now() + interval '21 days') as same from public.platform_notices where id='school/2'"))[0].same;
      assert.equal(kept, true);
      assert.equal((await rows(db, "select count(*)::int n from public.platform_notices where source_id='school'"))[0].n, 3);   // 복사 없음
      assert.equal((await rows(db, "select count(*)::int n from public.notice_club_meta where origin='school_notice'"))[0].n, 2);
    });

    await t.test('anon reads nothing; authenticated cannot write; flagged rows are invisible to users', async () => {
      await db.exec('set role anon');
      for (const table of ['clubs', 'notice_club_meta', 'club_collection_state', 'club_recruit_months'])
        await assert.rejects(db.query(`select * from public.${table}`), /permission denied/);
      await db.exec('reset role');
      await asUser(db, u2, async () => {
        const ids = (await rows(db, "select id from public.platform_notices where source_id like 'club-%' order by id")).map((r) => r.id);
        assert.deepEqual(ids, ['club-campus/3', 'club-federation/1', 'club-federation/2']);
        assert.equal((await rows(db, "select count(*)::int n from public.platform_sources where id='club-flagged'"))[0].n, 0);
        assert.equal((await rows(db, "select count(*)::int n from public.notice_club_meta where flagged is not null"))[0].n, 0);
        for (const sql of [
          "insert into public.notice_club_meta(notice_id,origin) values ('school/3','share')",
          "update public.notice_club_meta set category='central'",
          'delete from public.notice_club_meta',
          "insert into public.clubs(name,kind,source_url) values ('x','central','https://x')",
        ]) await assert.rejects(db.exec(sql), /permission denied/);
        await assert.rejects(db.query("select public.club_upsert_posts('[]')"), /permission denied/);
        await assert.rejects(db.query("select public.club_sync_directory('https://x','[]')"), /permission denied/);
      });
    });

    await t.test('public RPCs (share preview, sitemap, RSS) never return club sources', async () => {
      await db.exec('set role anon');
      try {
        assert.equal((await rows(db, "select * from public.get_public_notice('club-campus/3')")).length, 0);
        assert.equal((await rows(db, "select * from public.get_public_notice('club-federation/1')")).length, 0);
        assert.equal((await rows(db, "select * from public.get_public_notice('school/1')")).length, 1);   // 학교 공지는 그대로 공개
        const map = (await rows(db, 'select public.get_public_sitemap(0) m'))[0].m;
        assert.deepEqual(map.notices.map((n) => n.id).sort(), ['school/1', 'school/2', 'school/3']);
        const feed = (await rows(db, 'select id from public.get_public_notice_feed()')).map((r) => r.id).sort();
        assert.deepEqual(feed, ['school/1', 'school/2', 'school/3']);
      } finally { await db.exec('reset role'); }
    });

    await t.test('club sources stay out of AI judgment, translation, graduation and waiting queues', async () => {
      // 번역 대기열 시험용 영어 본문 글을 동아리 출처에 직접 넣는다(실제 수집은 짧은 한국어 한 줄만 넣는다).
      await db.exec(`insert into public.platform_notices(id,source_id,article_no,title,category,url,posted_on,first_seen,fetched_at,body,deadline,images)
        values ('club-campus/90','club-campus','90','[인턴] Software internship','동아리','https://linkareer.com/activity/90','2026-12-20',now()-interval '30 hours',now(),'${english}',now()+interval '10 days','[]'),
               ('club-campus/91','club-campus','91','[인턴] 동아리 인턴 연계 모집','동아리','https://linkareer.com/activity/91','2026-12-20',now()-interval '3 hours',now(),'${korean}',now()+interval '10 days','[]')`);
      await asService(db, async () => {
        const pending = (await rows(db, `select notice_id from public.list_byok_pending_school('${u1}', 6)`)).map((r) => r.notice_id);
        assert.ok(pending.includes('school/2') && !pending.some((id) => id.startsWith('club-')), pending.join());
        const translate = (await rows(db, `select notice_id from public.list_byok_pending_translation('${u1}', 3)`)).map((r) => r.notice_id);
        assert.ok(translate.includes('school/3') && !translate.some((id) => id.startsWith('club-')), translate.join());
        await db.query("select public.enqueue_graduation_assessments(100, '{}')");
        const grad = (await rows(db, 'select notice_id from public.user_notice_graduation_assessments')).map((r) => r.notice_id);
        assert.ok(grad.includes('school/2') && !grad.some((id) => id.startsWith('club-')), grad.join());
        assert.equal((await rows(db, `select public.notice_ai_waiting('${u1}','school/2') w`))[0].w, true);
        for (const id of ['club-campus/91', 'club-campus/90', 'club-federation/1'])
          assert.equal((await rows(db, `select public.notice_ai_waiting('${u1}','${id}') w`))[0].w, false, id);
        const pairs = (await rows(db, `select notice_id from public.notice_ai_waiting_pairs(array['${u1}'::uuid,'${u1}'::uuid,'${u1}'::uuid], array['school/2','club-campus/91','club-campus/90'])`)).map((r) => r.notice_id);
        assert.deepEqual(pairs, ['school/2']);
      });
      await asUser(db, u1, async () => {
        const waiting = (await rows(db, 'select * from public.my_ai_waiting_notices()')).map((r) => r.my_ai_waiting_notices);
        assert.ok(!waiting.some((id) => id.startsWith('club-')), waiting.join());
      });
    });

    await t.test('directory sync and its RLS keep working (unchanged rows keep updated_at)', async () => {
      const row = { name: '패거리', kind: 'central', campus: '인사', summary: '소개', links: [{ type: 'instagram', url: 'https://www.instagram.com/x' }],
        recruit_hint: '상시 모집', source_url: 'https://a.example/1' };
      const sync = (list) => asService(db, () => db.query('select public.club_sync_directory($1,$2::jsonb) n', ['https://a.example/1', JSON.stringify(list)]));
      await sync([row, { ...row, name: '다정', flagged: 'religion' }]);
      const before = (await rows(db, "select updated_at from public.clubs where name='패거리'"))[0].updated_at;
      await sync([row, { ...row, name: '다정', flagged: 'religion' }]);
      assert.equal((await rows(db, "select updated_at from public.clubs where name='패거리'"))[0].updated_at.getTime(), before.getTime());
      await sync([]);   // 빈 목록은 아무것도 지우지 않는다
      assert.equal((await rows(db, 'select count(*)::int n from public.clubs where removed_at is null'))[0].n, 2);
      await sync([row]);
      assert.equal((await rows(db, "select removed_at is not null as gone from public.clubs where name='다정'"))[0].gone, true);
      await asUser(db, u1, async () => assert.deepEqual((await rows(db, 'select name from public.clubs')).map((r) => r.name), ['패거리']));
      await assert.rejects(db.query("insert into public.clubs(name,kind,source_url,links) values ('h','central','https://a','[{\"type\":\"other\",\"url\":\"http://x\"}]')"), /check constraint/);
      await assert.rejects(db.query("insert into public.clubs(name,kind,source_url) values ('k','bad','https://a')"), /check constraint/);
      await db.exec("insert into public.clubs(name,kind,org,source_url) values ('학회','academic','철학과','https://a'),('학회','academic',null,'https://b')");
      await assert.rejects(db.query("insert into public.clubs(name,kind,source_url) values ('학회','academic','https://c')"), /duplicate key/);
      await assert.rejects(db.query("insert into public.clubs(name,kind,org,source_url) values ('학회','academic','철학과','https://c')"), /duplicate key/);
    });
  } finally { await db.close(); }
});
