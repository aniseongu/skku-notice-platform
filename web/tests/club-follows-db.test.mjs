import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { autoApprove } from './club-auto-approve.mjs';
import { installStorageFixture } from './storage-fixture.mjs';

const dir = new URL('../../supabase/migrations/', import.meta.url);
const [u1, u2, u3, admin] = [1, 2, 3, 9].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const FORM = 'https://forms.gle/abc123';

async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions;
    insert into auth.users values ('${u1}','a@x.kr'),('${u2}','b@x.kr'),('${u3}','c@x.kr'),('${admin}','admin@x.kr');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await autoApprove(db);
  await db.exec(`insert into public.admin_users(user_id) values ('${admin}');
    insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x'),('연합 스터디','federation','https://x'),('기독 동아리','central','https://x');`);
  return db;
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
const asService = async (db, fn) => { await db.exec('set role service_role'); try { return await fn(); } finally { await db.exec('reset role'); } };
const clubId = async (db, name) => (await rows(db, 'select id from public.clubs where name=$1', [name]))[0].id;
const soon = () => new Date(Date.now() + 10 * 86400e3).toISOString();

test('follows: RLS isolation, cap 100, anon denied', async () => {
  const db = await build();
  try {
    const id = await clubId(db, '패거리');
    await as(db, u1, () => db.exec(`insert into public.user_club_follows(user_id,club_id) values ('${u1}', ${id})`));
    await as(db, u2, async () => {
      assert.equal((await rows(db, 'select count(*)::int n from public.user_club_follows'))[0].n, 0);
      await assert.rejects(db.exec(`insert into public.user_club_follows(user_id,club_id) values ('${u1}', ${id})`), /row-level security/);
      await db.exec('delete from public.user_club_follows'); // 남의 행은 지워지지 않는다
    });
    await as(db, u1, async () => assert.equal((await rows(db, 'select count(*)::int n from public.user_club_follows'))[0].n, 1));
    await db.exec('set role anon');
    await assert.rejects(db.query('select * from public.user_club_follows'), /permission denied/);
    await db.exec('reset role');
    await db.exec(`insert into public.clubs(name,kind,source_url) select '대량 동아리' || g, 'college', 'https://x' from generate_series(1,110) g`);
    const ids = (await rows(db, "select id from public.clubs where name like '대량%' order by id")).map((r) => r.id);
    await as(db, u2, async () => {
      for (const c of ids.slice(0, 100)) await db.exec(`insert into public.user_club_follows(user_id,club_id) values ('${u2}', ${c})`);
      await assert.rejects(db.exec(`insert into public.user_club_follows(user_id,club_id) values ('${u2}', ${ids[100]})`), /club_follow_limit/);
    });
  } finally { await db.close(); }
});

test('push candidates: followers get new club recruitments even with board notifications off', async () => {
  const db = await build();
  try {
    const mine = await clubId(db, '패거리');
    const fed = await clubId(db, '연합 스터디');
    await db.exec(`
      insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at) values
        ('${u1}','https://fcm.googleapis.com/fcm/send/a','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '2 days'),
        ('${u2}','https://fcm.googleapis.com/fcm/send/b','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '2 days');
      update public.user_source_subscriptions set notifications_enabled = false where source_id like 'club-%';
      insert into public.user_club_follows(user_id,club_id,created_at) values ('${u1}', ${mine}, now()-interval '1 day'), ('${u1}', ${fed}, now()-interval '1 day');
    `);
    const post = (id, src, club, over = {}) => db.exec(`
      insert into public.platform_notices(id,source_id,article_no,title,category,url,posted_on,first_seen,fetched_at,body,deadline)
        values ('${src}/${id}','${src}','${id}','${over.title ?? '패거리 부원 모집'}','동아리','${FORM}', (now() at time zone 'Asia/Seoul')::date,
          ${over.firstSeen ?? 'now()'}, now(), '', now() + interval '5 days');
      insert into public.notice_club_meta(notice_id,club_id,category,flagged,origin,origin_post_id)
        values ('${src}/${id}', ${club}, 'central', ${over.flagged ? `'${over.flagged}'` : 'null'}, 'blog', '${id}');`);
    await post(1, 'club-campus', mine);
    await post(2, 'club-federation', fed, { title: '연합 스터디 모집' });
    await post(3, 'club-flagged', mine, { flagged: 'religion' });
    await post(4, 'club-campus', mine, { firstSeen: "now() - interval '3 days'" }); // 팔로우보다 먼저 올라온 글(폭주 방지)
    await post(5, 'club-campus', await clubId(db, '기독 동아리')); // 팔로우하지 않은 동아리
    const run = async () => asService(db, async () => (await db.query('select user_id, notice_id, kind, silent from public.list_notice_push_candidates(100)')).rows);
    let r = await run();
    assert.deepEqual(r.map((x) => [x.user_id, x.notice_id, x.kind, x.silent]).sort(),
      [[u1, 'club-campus/1', 'new_notice', false], [u1, 'club-federation/2', 'new_notice', false]]); // 관심 동아리 새 모집 글은 소리
    // 게시판 알림을 켜면 같은 글이 두 번 나오지 않는다
    await db.exec("update public.user_source_subscriptions set notifications_enabled = true where user_id = '" + u1 + "' and source_id = 'club-campus'");
    r = (await run()).filter((x) => x.user_id === u1 && x.notice_id === 'club-campus/1');
    assert.equal(r.length, 1);
    // 숨겨진(club-flagged로 옮겨진) 글은 팔로워에게도 가지 않는다
    await db.exec("update public.platform_notices set source_id = 'club-flagged' where id = 'club-campus/1'");
    assert.ok(!(await run()).some((x) => x.notice_id === 'club-campus/1'));
  } finally { await db.close(); }
});

test('operators: request flow, admin-only decisions, permissions and link validation', async (t) => {
  const db = await build();
  try {
    const id = await clubId(db, '패거리');
    const request = (user, club = id, name = null, msg = '회장입니다') =>
      as(db, user, async () => (await db.query('select public.club_request_operator($1,$2,$3) id', [club, name, msg])).rows[0].id);

    await t.test('request, duplicate pending request, rate limit, privacy', async () => {
      const first = await request(u1);
      assert.equal(await request(u1), first);
      await assert.rejects(request(u1, id, null, 'x'.repeat(201)), /club_invalid_input/);
      await assert.rejects(request(u1, null, null), /club_invalid_input/);
      await assert.rejects(request(u1, id, '둘 다'), /club_invalid_input/);
      await request(u1, null, '새 동아리 하나'); await request(u1, null, '새 동아리 둘');
      await assert.rejects(request(u1, null, '새 동아리 셋'), /club_rate_limited/);
      await as(db, u2, async () => {
        assert.deepEqual(await rows(db, 'select * from public.club_my_operator_requests()'), []);
        await assert.rejects(db.query('select * from public.club_operator_requests'), /permission denied/);
        await assert.rejects(db.query('select * from public.admin_list_operator_requests()'), /admin_only/);
        await assert.rejects(db.query('select public.admin_decide_operator_request($1, true, null)', [first]), /admin_only/);
      });
      await as(db, u1, async () => assert.equal((await rows(db, 'select * from public.club_my_operator_requests()')).length, 3));
      await db.exec('set role anon');
      await assert.rejects(db.query("select public.club_request_operator(1,null,'')"), /permission denied/);
      await db.exec('reset role');
    });

    await t.test('non-operators cannot update, post, read last post or count followers', async () => {
      await as(db, u2, async () => {
        await assert.rejects(db.query("select public.club_update_profile($1,'소개','[]')", [id]), /club_operator_only/);
        await assert.rejects(db.query('select public.club_post_official($1,null,true,null,null,null)', [id]), /club_operator_only/);
        await assert.rejects(db.query('select * from public.club_last_post($1)', [id]), /club_operator_only/);
        await assert.rejects(db.query('select public.club_follower_count($1)', [id]), /club_operator_only/);
      });
    });

    await t.test('admin approves; operator updates profile and posts official notices', async () => {
      const [req] = await as(db, admin, () => rows(db, "select id, email from public.admin_list_operator_requests('pending') where user_id = $1 and club_id = $2", [u1, id]));
      assert.equal(req.email, 'a@x.kr');
      await as(db, admin, () => db.query('select public.admin_decide_operator_request($1, true, null)', [req.id]));
      await as(db, admin, async () => assert.rejects(db.query('select public.admin_decide_operator_request($1, true, null)', [req.id]), /club_not_available/));
      await as(db, u1, async () => {
        assert.deepEqual((await rows(db, 'select * from public.club_my_operator_clubs()')).map((r) => r.club_my_operator_clubs), [id]);
        const ok = JSON.stringify([{ type: 'instagram', url: 'https://www.instagram.com/pag.geori/' }, { type: 'blog', url: 'https://blog.naver.com/paggeori' },
          { type: 'linktree', url: 'https://linktr.ee/pag' }, { type: 'homepage', url: 'https://pag.example.kr/about' }, { type: 'blog', url: 'https://pag.tistory.com' }]);
        await db.query('select public.club_update_profile($1,$2,$3::jsonb)', [id, '코딩 동아리예요 010-1234-5678', ok]);
        const [c] = await rows(db, 'select op_summary, jsonb_array_length(op_links) n from public.clubs where id=$1', [id]);
        assert.deepEqual(c, { op_summary: '코딩 동아리예요', n: 5 });
        for (const bad of [{ type: 'kakao', url: 'https://open.kakao.com/o/abc' }, { type: 'instagram', url: 'https://www.instagram.com/p/abc123/' },
          { type: 'homepage', url: 'http://pag.example.kr' }, { type: 'homepage', url: 'https://u@pag.example.kr' }, { type: 'homepage', url: 'https://pag.example.kr:8080' },
          { type: 'blog', url: 'https://blog.naver.com.evil.com/x' }, { type: 'linktree', url: 'https://linktr.ee.evil.com/x' }, { type: 'x', url: 'https://a.kr' }])
          await assert.rejects(db.query('select public.club_update_profile($1,$2,$3::jsonb)', [id, '소개', JSON.stringify([bad])]), /club_invalid_input/, JSON.stringify(bad));
        await assert.rejects(db.query('select public.club_update_profile($1,$2,$3::jsonb)', [id, '가'.repeat(201), '[]']), /club_invalid_input/);

        const nid = (await db.query('select public.club_post_official($1,$2,false,$3,null,$4) id', [id, soon(), FORM, '신입 모집'])).rows[0].id;
        const [n] = await rows(db, 'select n.source_id, n.category, m.official, m.origin from public.platform_notices n join public.notice_club_meta m on m.notice_id=n.id where n.id=$1', [nid]);
        assert.deepEqual(n, { source_id: 'club-campus', category: '중앙동아리', official: true, origin: 'operator' });
        assert.equal((await db.query('select public.club_post_official($1,$2,false,$3,null,$4) id', [id, soon(), 'https://tally.so/r/new', '고침'])).rows[0].id, nid);
        assert.equal((await rows(db, 'select apply_url from public.notice_club_meta where notice_id=$1', [nid]))[0].apply_url, 'https://tally.so/r/new');
        await assert.rejects(db.query("select public.club_post_official($1,null,true,'https://bit.ly/x',null,null)", [id]), /club_invalid_input/);
        const last = await rows(db, 'select * from public.club_last_post($1)', [id]);
        assert.equal(last[0].apply_url, 'https://tally.so/r/new');
        assert.equal((await rows(db, 'select public.club_follower_count($1) n', [id]))[0].n, 0);
      });
      // 다른 사용자의 제보는 공식이 아니다
      const sub = await as(db, u2, async () => (await db.query("select public.club_submit_recruitment('패거리',null,$1,false,$2,null,null) id", [new Date(Date.now() + 30 * 86400e3).toISOString(), FORM])).rows[0].id);
      assert.equal((await rows(db, 'select official from public.notice_club_meta where notice_id=$1', [sub]))[0].official, false);
      // 디렉터리 갱신은 운영진 입력을 덮어쓰지 않는다
      await asService(db, () => db.query("select public.club_sync_directory('https://x', $1::jsonb)", [JSON.stringify([{ name: '패거리', kind: 'central', summary: '새 소개', links: [], source_url: 'https://x' }])]));
      assert.equal((await rows(db, 'select op_summary from public.clubs where id=$1', [id]))[0].op_summary, '코딩 동아리예요');
    });

    await t.test('rejection does not grant access', async () => {
      const rid = await request(u3, id, null, '신청');
      await as(db, admin, () => db.query('select public.admin_decide_operator_request($1, false, null)', [rid]));
      await as(db, u3, async () => assert.rejects(db.query('select public.club_follower_count($1)', [id]), /club_operator_only/));
      await as(db, u3, async () => assert.equal((await rows(db, 'select status from public.club_my_operator_requests()'))[0].status, 'rejected'));
    });
  } finally { await db.close(); }
});
