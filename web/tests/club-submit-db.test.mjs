import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 동아리 모집 글은 기존 공지 표(platform_notices)에 club 출처로 담긴다. 이 시험은 모든 이전 migration 위에 적용해
// RLS·구독 기본값·공개 경로·AI 대기열 제외가 실제 함수 정의에서 지켜지는지 확인한다.
const migration = '20261222100000_club_recruit.sql';
const fixes = ['20261222110000_club_campus_default.sql', '20261222120000_club_review_fixes.sql', '20261222130000_club_dedupe.sql', '20261222140000_club_security_fixes.sql', '20261222150000_everytime_session.sql', '20261222160000_everytime_rotated_at.sql'];
const compliant = '20261222170000_club_compliant.sql';
const hardening = '20261222180000_club_submit_hardening.sql';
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
    create table storage.objects(id int primary key, bucket_id text, name text, version text);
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
  for (const f of fixes) await db.exec(await readFile(new URL(f, dir), 'utf8'));
  await db.exec(`insert into public.clubs(name,kind,source_url) values ('패거리','central','https://x'),('열정 연구회','academic','https://x'),('기독 동아리','central','https://x')`);
  await db.exec(`insert into public.platform_notices(id,source_id,article_no,title,category,url,posted_on,first_seen,fetched_at,body) values ('club-campus/1','club-campus','1','에타 글','동아리','https://everytime.kr/1','2026-12-20',now(),now(),'x'); insert into public.notice_club_meta(notice_id,origin,origin_post_id) values ('club-campus/1','everytime','1')`);
  await db.exec(await readFile(new URL(compliant, dir), 'utf8'));
  await db.exec(await readFile(new URL(hardening, dir), 'utf8'));
  return db;
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const asService = async (db, fn) => { await db.exec('set role service_role'); try { return await fn(); } finally { await db.exec('reset role'); } };
const asUser = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};


const FORM = 'https://forms.gle/abc123';
const soon = () => new Date(Date.now() + 10 * 86400e3).toISOString();
const submit = (db, user, over = {}) => asUser(db, user, async () => {
  const a = { name: '패거리', cat: 'unknown', deadline: soon(), always: false, apply: FORM, insta: null, summary: '신입 부원을 모집해요', ...over };
  return (await db.query('select public.club_submit_recruitment($1,$2,$3,$4,$5,$6,$7) id', [a.name, a.cat, a.deadline, a.always, a.apply, a.insta, a.summary])).rows[0].id;
});

test('compliance migration removes the Everytime base and keeps clubs readable', async () => {
  const db = await build();
  try {
    assert.equal((await rows(db, "select count(*)::int n from public.platform_notices where id='club-campus/1'"))[0].n, 0);
    for (const name of ['ops_secrets', 'ops_action_log']) assert.equal((await rows(db, 'select to_regclass($1) r', ['public.' + name]))[0].r, null);
    assert.equal((await rows(db, "select count(*)::int n from pg_proc where proname in ('admin_everytime_status','ops_rate_limit_hit')"))[0].n, 0);
    await assert.rejects(db.exec("insert into public.notice_club_meta(notice_id,origin) values ('school/2','everytime')"), /check constraint|permission/);
    await db.exec((await readFile(new URL(compliant, dir), 'utf8')).replace(/^begin;|commit;$/gm, '')); // 두 번 적용해도 된다
  } finally { await db.close(); }
});

test('club_submit_recruitment: auth, validation, privacy, dedupe, rate limit, hide', async (t) => {
  const db = await build();
  try {
    await t.test('anon denied and unauthenticated session denied', async () => {
      await db.exec('set role anon');
      await assert.rejects(db.query("select public.club_submit_recruitment('x',null,null,false,null,null,null)"), /permission denied/);
      await db.exec('reset role');
      await assert.rejects(asService(db, () => db.query("select public.club_submit_recruitment('패거리',null,null,true,null,null,null)")), /club_auth_required/);
    });

    await t.test('creates a visible notice matched to the directory club, no author column reachable', async () => {
      const id = await submit(db, u1, { summary: '신입 부원을 모집해요 010-1234-5678 a@b.com https://x.kr', insta: 'https://www.instagram.com/p/Cabc123xyz' });
      const [n] = await rows(db, 'select n.source_id, n.category, n.title, n.body, n.url, m.origin, m.club_id is not null as matched, m.instagram_url, m.apply_url, m.flagged from public.platform_notices n join public.notice_club_meta m on m.notice_id=n.id where n.id=$1', [id]);
      assert.deepEqual(n, { source_id: 'club-campus', category: '중앙동아리', title: '패거리 부원 모집', body: '신입 부원을 모집해요', url: FORM,
        origin: 'submitted', matched: true, instagram_url: 'https://www.instagram.com/p/Cabc123xyz/', apply_url: FORM, flagged: null });
      await asUser(db, u2, async () => {
        assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [id]))[0].n, 1);
        for (const table of ['club_submissions', 'club_reports', 'club_actions'])
          await assert.rejects(db.query(`select * from public.${table}`), /permission denied/);
        assert.deepEqual(await rows(db, 'select * from public.club_my_submission_ids()'), []);
        assert.equal((await rows(db, "select count(*)::int n from information_schema.columns where table_name='notice_club_meta' and column_name like '%submit%'"))[0].n, 0);
      });
      await asUser(db, u1, async () => assert.deepEqual((await rows(db, 'select * from public.club_my_submission_ids()')).map((r) => r.club_my_submission_ids), [id]));
    });

    await t.test('URL allowlists and field limits', async () => {
      const ok = ['https://docs.google.com/forms/d/e/abc/viewform?usp=sf_link', 'https://forms.office.com/r/abc', 'https://form.naver.com/response/abc',
        'https://tally.so/r/abc', 'https://my.typeform.com/to/abc'];
      const bad = ['http://forms.gle/a', 'https://forms.gle:443/a', 'https://user@forms.gle/a', 'https://forms.gle.evil.com/a', 'https://evilforms.gle/a',
        'https://docs.google.com/document/d/1', 'https://docs.google.com/forms/../x', 'https://bit.ly/a', 'https://typeform.com/x', 'javascript:alert(1)', 'https://forms.gle/a b'];
      for (const apply of ok) assert.equal((await asService(db, () => db.query('select public.club_apply_url_ok($1) ok', [apply]))).rows[0].ok, true, apply);
      for (const apply of bad) await assert.rejects(submit(db, u2, { name: '검사 동아리', apply }), /club_invalid_input/, apply);
      for (const insta of ['https://www.instagram.com/club/', 'https://instagram.com/p/Cabc123xyz/', 'https://www.instagram.com/p/Cabc123xyz/?igsh=1', 'http://www.instagram.com/p/Cabc123xyz/'])
        await assert.rejects(submit(db, u2, { name: '검사 동아리', insta }), /club_invalid_input/, insta);
      await assert.rejects(submit(db, u2, { name: 'x'.repeat(41) }), /club_invalid_input/);
      await assert.rejects(submit(db, u2, { name: '<b>가나다</b>' }), /club_invalid_input/);
      await assert.rejects(submit(db, u2, { name: '검사 동아리', summary: '가'.repeat(81) }), /club_invalid_input/);
      await assert.rejects(submit(db, u2, { name: '검사 동아리', cat: 'bad' }), /club_invalid_input/);
      await assert.rejects(submit(db, u2, { name: '검사 동아리', deadline: new Date(Date.now() - 86400e3).toISOString() }), /club_invalid_input/);
      await assert.rejects(submit(db, u2, { name: '검사 동아리', always: true }), /club_invalid_input/);
    });
  } finally { await db.close(); }
});

test('club_submit_recruitment: dedupe, flagging, rate limit, report and withdraw', async (t) => {
  const db = await build();
  try {
    const first = await submit(db, u1, { name: '코딩 모임' });
    await t.test('same club and deadline day returns the existing notice', async () => {
      assert.equal(await submit(db, u1, { name: '코딩  모임', apply: 'https://tally.so/r/zzz' }), first);
      assert.equal((await rows(db, "select count(*)::int n from public.platform_notices where title like '코딩 모임%'"))[0].n, 1);
      // 다른 사람이 같은 동아리·마감으로 올리면 합치지 않고 별도 공지가 된다(자리 차지 방지).
      const second = await submit(db, u2, { name: '코딩 모임', apply: 'https://tally.so/r/real' });
      assert.notEqual(second, first);
      assert.equal((await rows(db, 'select apply_url from public.notice_club_meta where notice_id=$1', [first]))[0].apply_url, FORM);
      assert.equal((await rows(db, 'select apply_url from public.notice_club_meta where notice_id=$1', [second]))[0].apply_url, 'https://tally.so/r/real');
      const other = await submit(db, u2, { name: '코딩 모임', deadline: new Date(Date.now() + 40 * 86400e3).toISOString() });
      assert.notEqual(other, first);
    });

    await t.test('religion/politics names go to club-flagged and are invisible; federation goes to its board', async () => {
      const flagged = await submit(db, u2, { name: '기독 동아리' });
      assert.match(flagged, /^club-flagged\//);
      const fed = await submit(db, u2, { name: '연합 스터디', cat: 'federation' });
      assert.match(fed, /^club-federation\//);
      await asUser(db, u1, async () => {
        assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [flagged]))[0].n, 0);
        assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [fed]))[0].n, 1);
      });
    });

    await t.test('rate limit is 5 submissions per day per user', async () => {
      const u3 = '00000000-0000-0000-0000-000000000003';
      await db.exec(`insert into auth.users values ('${u3}')`);
      for (let i = 0; i < 5; i += 1) await submit(db, u3, { name: `속도 동아리${i}번` });
      await assert.rejects(submit(db, u3, { name: '속도 동아리 여섯' }), /club_rate_limited/);
      await assert.rejects(submit(db, u3, { name: '속도 동아리0번', apply: 'bad' }), /club_invalid_input/); // 검증 실패는 횟수를 쓰지 않는다
    });

    await t.test('three distinct reporters hide it, authors cannot report themselves, repeats are ignored', async () => {
      const id = await submit(db, u1, { name: '신고 대상 동아리' });
      const reporters = ['00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000012', '00000000-0000-0000-0000-000000000013'];
      for (const r of reporters) await db.exec(`insert into auth.users values ('${r}')`);
      await asUser(db, u1, async () => assert.rejects(db.query('select public.club_report($1)', [id]), /club_not_available/));
      const report = (r) => asUser(db, r, () => db.query('select public.club_report($1)', [id]));
      await report(reporters[0]); await report(reporters[0]); await report(reporters[1]);
      await asUser(db, u2, async () => assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [id]))[0].n, 1));
      await report(reporters[2]);
      await asUser(db, u2, async () => assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [id]))[0].n, 0));
      await asUser(db, u1, async () => assert.deepEqual(await rows(db, 'select * from public.club_my_submission_ids() r where r = $1', [id]), []));
      await asUser(db, u2, async () => assert.rejects(db.query('select public.club_report($1)', [id]), /club_not_available/));
      await db.exec('set role anon');
      await assert.rejects(db.query("select public.club_report('x')"), /permission denied/);
      await db.exec('reset role');
    });

    await t.test('only the author can withdraw; withdrawn rows disappear for everyone', async () => {
      const id = await submit(db, u1, { name: '철회 동아리' });
      await asUser(db, u2, async () => assert.rejects(db.query('select public.club_withdraw($1)', [id]), /club_not_available/));
      await asUser(db, u1, () => db.query('select public.club_withdraw($1)', [id]));
      await asUser(db, u2, async () => assert.equal((await rows(db, 'select count(*)::int n from public.platform_notices where id=$1', [id]))[0].n, 0));
      // 철회한 모집은 열린 모집이 아니므로 같은 마감으로 다시 올릴 수 있다
      assert.notEqual(await submit(db, u1, { name: '철회 동아리' }), id);
    });
  } finally { await db.close(); }
});

test('submission never overrides a blog-origin post of the same club and deadline', async () => {
  const db = await build();
  try {
    const dl = soon();
    const clubId = (await rows(db, "select id from public.clubs where name='패거리'"))[0].id;
    await asService(db, () => db.query('select public.club_upsert_posts($1::jsonb)', [JSON.stringify([{ origin: 'blog', origin_post_id: '555', article_no: '555',
      title: '패거리 신입 부원 모집', url: 'https://blog.naver.com/paggeori/1', posted_on: '2026-12-20', deadline: dl, always_open: false,
      club_id: clubId, category: 'central', flagged: null, apply_url: 'https://forms.gle/own', body: '모집' }])]));
    const mine = await submit(db, u1, { name: '패거리', deadline: dl, apply: 'https://forms.gle/fake' });
    assert.notEqual(mine, 'club-campus/555');
    assert.equal((await rows(db, "select apply_url from public.notice_club_meta where notice_id='club-campus/555'"))[0].apply_url, 'https://forms.gle/own');
    assert.equal((await rows(db, "select title from public.platform_notices where id='club-campus/555'"))[0].title, '패거리 신입 부원 모집');
  } finally { await db.close(); }
});
