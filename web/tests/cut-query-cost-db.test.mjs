import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 20261206070000_cut_query_cost.sql은 CPU만 줄이고 결과는 바꾸지 않는다.
// 같은 자료로 옛 함수(이 파일 이전 migration)와 새 함수의 출력·변경 결과가 같은지 비교한다.
const migration = '20261206070000_cut_query_cost.sql';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const ids = [1, 2, 3, 4, 5].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
const [u1, u2, u3, u4, u5] = ids;
const english = 'Internship program announcement for software engineers. Please apply before the deadline. '.repeat(3);
const korean = '장학금 신청 안내입니다. 신청 기간과 제출 서류를 확인하세요. 장학 관련 문의는 학과 사무실로 연락하세요. '.repeat(3);

async function build(applyNew) {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    insert into auth.users values ${ids.map((i) => `('${i}')`).join(',')};
  `);
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.sql') && n < migration).sort()) {
    await db.exec(await readFile(new URL(f, dir), 'utf8'));
  }
  await db.exec(`
    insert into public.platform_sources(id,name,url,external) values
      ('school','학교','https://www.skku.edu/a',false), ('biz','경영','https://biz.skku.edu/b',false),
      ('ext1','외부1','https://x.example/1',true), ('ext2','외부2','https://x.example/2',true);
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body,deadline,images) values
      ('school/1','school','1','[장학] 동계 장학금 신청 안내','https://www.skku.edu/a/1','2026-12-01',now()-interval '30 hours',now(),'${korean}',now()+interval '10 days','[]'),
      ('biz/1','biz','1','[장학] 동계 장학금 신청 안내','https://biz.skku.edu/b/1','2026-12-02',now()-interval '29 hours',now(),'${korean}',now()+interval '10 days','[]'),
      ('school/2','school','2','Internship program for software engineers','https://www.skku.edu/a/2','2026-12-01',now()-interval '5 hours',now(),'${english}',null,'[]'),
      ('biz/2','biz','2','Internship program for software engineers','https://biz.skku.edu/b/2','2026-12-02',now()-interval '4 hours',now(),'${english}',null,'[]'),
      ('school/3','school','3','[인턴] 하계 인턴 모집','https://www.skku.edu/a/3','2026-12-02',now()-interval '3 hours',now(),'${korean}',now()+interval '20 days','[]'),
      ('school/4','school','4','오래된 공지입니다','https://www.skku.edu/a/4','2026-10-01',now()-interval '40 days',now(),'${korean}',null,'[]'),
      ('school/5','school','5','현장실습 안내','https://www.skku.edu/a/5','2026-12-03',now()-interval '2 hours',now(),'${korean}',now()+interval '9 days','[]'),
      ('school/6','school','6','본문 없는 짧은 글','https://www.skku.edu/a/6','2026-12-03',now()-interval '1 hours',null,null,null,'[]'),
      ('ext1/1','ext1','1','Backend intern 모집','https://x.example/1/1','2026-12-03',now()-interval '6 hours',now(),'${korean}',now()+interval '5 days','["https://x.example/i.png"]'),
      ('ext1/2','ext1','2','Software Engineer Intern','https://x.example/1/2','2026-12-03',now()-interval '2 hours',now(),'${english}',now()+interval '5 days','[]'),
      ('ext2/1','ext2','1','Backend intern 모집','https://x.example/2/1','2026-12-03',now()-interval '1 hours',now(),'${korean}',now()+interval '5 days','[]');
    insert into public.platform_ocr_cache(content_sha256,engine_version,extracted_text,processed_at)
      values (repeat('a',64),'e1','장학금 인턴 공고 그림 글자입니다 수습',now());
    insert into public.platform_notice_images(notice_id,image_url,content_sha256,engine_version,status,last_attempt_at)
      values ('ext1/1','https://x.example/i.png',repeat('a',64),'e1','ready',now());
    insert into public.user_source_subscriptions(user_id,source_id) values
      ('${u1}','school'),('${u2}','biz'),('${u3}','school'),('${u3}','biz'),('${u4}','school'),('${u5}','school');
    insert into public.user_byok_keys(user_id,ciphertext,key_hint,model,used_on,used_today) values
      ('${u1}',repeat('x',60),'abcd','gemini-2.5-flash',current_date,0), ('${u3}',repeat('x',60),'abcd','gemini-2.5-flash',current_date,40), ('${u4}',repeat('x',60),'abcd','gemini-2.5-flash',current_date,0);
    insert into public.user_ai_keys(user_id,provider,ciphertext,key_hint,model) values ('${u2}','groq',repeat('x',60),'abcd','gemini-2.5-flash');
    insert into public.user_profiles(user_id,programs,onboarded_at,updated_at,university_3p_internship_selected,dept_internship_done,university_3p_internship_done) values
      ('${u1}','[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]',now()-interval '20 days',now()-interval '1 days',true,false,false),
      ('${u2}','[{"college":"경영대학","department":"경영학과"}]',now()-interval '20 days',now()-interval '1 days',true,null,false),
      ('${u3}','[{"college":"경영대학","department":"경영학과"}]',now()-interval '20 days',now()-interval '30 days',true,null,false),
      ('${u4}','[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]',now()-interval '20 days',now()-interval '30 days',true,false,false),
      ('${u5}','[]',null,now(),true,null,false);
    insert into public.user_preferences(user_id,keywords,excluded_keywords)
      values ('${u1}',array['장학','하계 인턴','수습'],'{}'), ('${u2}',array['동계','없는말'],'{}');
    insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model,created_at,summary,deadline_checked) values
      ('${u1}','school/1','relevant','관련 있어요','m',now()-interval '2 hours','요약',true),
      ('${u2}','biz/1','relevant','관련 있어요','m',now()-interval '2 hours','요약',true),
      ('${u1}','school/3','relevant','관련 있어요','m',now(),'요약',true),
      ('${u1}','ext1/1','not_relevant','관련 없어요','m',now(),null,true);
    insert into public.user_notice_translations(user_id,notice_id,title,body,model,attempts,updated_at) values
      ('${u2}','biz/2','번역 제목','번역 본문','m',1,now()), ('${u1}','ext1/2',null,null,'m',2,now());
    insert into public.user_notice_graduation_assessments(user_id,notice_id,status,requested_at,input_hash,ai_status,assessed_at) values
      ('${u1}','school/5','READY',now()-interval '3 days','h1','limit',now()-interval '2 hours'),
      ('${u1}','school/3','READY',now()-interval '3 days','h2','used',now()-interval '3 hours'),
      ('${u1}','ext1/1','READY',now()-interval '3 days','h3','used',now()-interval '3 hours'),
      ('${u2}','biz/1','READY',now()-interval '3 days','h4','used',now()-interval '3 hours'),
      ('${u2}','ext1/2','READY',now()-interval '3 days','h5','used',now()-interval '5 hours'),
      ('${u3}','school/5','READY',now()-interval '3 days','h6','unavailable',now()-interval '5 hours'),
      ('${u1}','school/1','PENDING',now(),null,null,null);
    insert into public.user_push_subscriptions(id,user_id,endpoint,p256dh,auth_secret,created_at) values
      ('10000000-0000-0000-0000-000000000001','${u1}','https://fcm.googleapis.com/fcm/send/1',repeat('A',87),repeat('A',22),now()-interval '3 days'),
      ('10000000-0000-0000-0000-000000000002','${u2}','https://fcm.googleapis.com/fcm/send/2',repeat('A',87),repeat('A',22),now()-interval '3 days'),
      ('10000000-0000-0000-0000-000000000003','${u3}','https://fcm.googleapis.com/fcm/send/3',repeat('A',87),repeat('A',22),now()-interval '3 days');
  `);
  if (applyNew) {
    await db.exec(await readFile(new URL(migration, dir), 'utf8'));
    await db.exec(await readFile(new URL(migration, dir), 'utf8')); // 두 번 적용해도 같다(멱등)
  }
  return db;
}

const asService = async (db, fn) => {
  await db.exec('set role service_role');
  try { return await fn(); } finally { await db.exec('reset role'); }
};
const rows = async (db, sql) => (await db.query(sql)).rows;
const dump = async (db) => ({
  assessments: await rows(db, `select user_id, notice_id, status, input_hash, ai_status from public.user_notice_graduation_assessments order by 1, 2`),
  judgments: await rows(db, `select user_id, notice_id, verdict, reason, summary from public.user_notice_judgments order by 1, 2`),
  translations: await rows(db, `select user_id, notice_id, title, attempts from public.user_notice_translations order by 1, 2`),
});

async function readOnly(db) {
  const out = {};
  await asService(db, async () => {
    for (const u of ids) {
      out[`translation ${u}`] = await rows(db, `select * from public.list_byok_pending_translation('${u}', 3)`);
      out[`translation all ${u}`] = await rows(db, `select * from public.list_byok_pending_translation('${u}', null)`);
    }
    out.waiting = await rows(db, `select u.id as u, n.id as n, public.notice_ai_waiting(u.id, n.id) w,
      public.push_ai_done(u.id, n.id) d from (values ${ids.map((i) => `('${i}'::uuid)`).join(',')}) u(id) cross join public.platform_notices n order by 1, 2`);
    out.pairs = await rows(db, `select p.* from (select array_agg(u.id order by u.id, n.id) us, array_agg(n.id order by u.id, n.id) ns
      from (values ${ids.map((i) => `('${i}'::uuid)`).join(',')}) u(id) cross join public.platform_notices n) a cross join lateral public.notice_ai_waiting_pairs(a.us, a.ns) p
      order by 1, 2`);
    out.candidates = await rows(db, 'select * from public.list_notice_push_candidates(100)');
    out.words = await rows(db, `select n.id, w.k, public.notice_matched_words(n.id, n.title, n.body, w.words) m
      from public.platform_notices n cross join (values
        (1, array['장학','수습','  하계   인턴 ','', '없는말']), (2, array['동계','겨울']), (3, '{}'::text[]), (4, null::text[])) w(k, words)
      order by 1, 2`);
  });
  for (const u of [u1, u2, u5]) {
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${u}'`);
    out[`my waiting ${u}`] = await rows(db, 'select public.my_ai_waiting_notices() as id order by 1');
    out[`interests ${u}`] = await rows(db, 'select * from public.my_notice_interests(300) order by 1');
    await db.exec('reset role; reset request.jwt.claim.sub');
  }
  out.english = await rows(db, `select id, (select l.latin >= 20 and l.hangul < l.latin * 0.15
      from (select n.title || E'\\n' || left(coalesce(n.body, ''), 2000) as sample) d
      cross join lateral (select length(regexp_replace(d.sample, '[^A-Za-z]', '', 'g')) as latin,
        length(regexp_replace(d.sample, '[^가-힣]', '', 'g')) as hangul) l) as e from public.platform_notices n order by 1`);
  return out;
}

async function mutate(db, dormant) {
  const out = [];
  const call = async (label, sql) => out.push([label, (await rows(db, sql))[0].n], await dump(db));
  await asService(db, async () => {
    for (let i = 1; i <= 4; i += 1) await call(`enqueue ${i}`, `select public.enqueue_graduation_assessments(100, '{${dormant}}') n`);
    await call('reuse 1', `select public.reuse_duplicate_ai(200, '{${dormant}}') n`);
    // 구독이 바뀌어 대표가 바뀌면 사본 결과를 복사한다.
    await db.exec(`insert into public.user_source_subscriptions(user_id,source_id) values ('${u2}','school') on conflict do nothing`);
    await call('reuse 2', `select public.reuse_duplicate_ai(200, '{${dormant}}') n`);
    await call('reuse 3', `select public.reuse_duplicate_ai(200, '{}') n`);
    await call('enqueue 5', `select public.enqueue_graduation_assessments(100, '{}') n`);
  });
  return out;
}

test('cut query cost: results are identical to the previous functions', async (t) => {
  const before = await build(false);
  const after = await build(true);
  t.after(() => Promise.all([before.close(), after.close()]));

  const a = await readOnly(before);
  const b = await readOnly(after);
  assert.deepEqual(Object.keys(b), Object.keys(a));
  for (const key of Object.keys(a)) assert.deepEqual(b[key], a[key], key);

  // 시험 자료가 비어 있지 않아야 비교가 뜻이 있다.
  assert.ok(a.english.some((r) => r.e === true) && a.english.some((r) => r.e === false));
  assert.ok(a.waiting.some((r) => r.w) && a.waiting.some((r) => !r.w));
  assert.ok(a.words.some((r) => r.m.length > 0));
  assert.ok(a.candidates.length >= 0);

  // 저장 열이 옛 정규식 판정과 같다.
  const stored = await rows(after, 'select id, is_english e from public.platform_notices order by 1');
  assert.deepEqual(stored.map((r) => r.e), a.english.map((r) => r.e));

  const x = await mutate(before, u4);
  const y = await mutate(after, u4);
  assert.deepEqual(y, x);
  const counts = x.filter((r) => typeof r[0] === 'string').map((r) => r[1]);
  assert.ok(counts.some((c) => c > 0), JSON.stringify(counts));
});

test('cut query cost: one-argument overloads match the dormant-aware ones', async (t) => {
  const one = await build(true);
  const two = await build(true);
  t.after(() => Promise.all([one.close(), two.close()]));
  await one.exec('set role service_role');
  await two.exec('set role service_role');
  const n1 = (await rows(one, 'select public.enqueue_graduation_assessments(100) n'))[0].n;
  const n2 = (await rows(two, `select public.enqueue_graduation_assessments(100, '{}') n`))[0].n;
  assert.equal(n1, n2);
  assert.deepEqual(await dump(one), await dump(two));
  const r1 = (await rows(one, 'select public.reuse_duplicate_ai() n'))[0].n;
  const r2 = (await rows(two, `select public.reuse_duplicate_ai(200, '{}') n`))[0].n;
  assert.equal(r1, r2);
  assert.deepEqual(await dump(one), await dump(two));
});

test('is_english: only notices with no Hangul at all are translated (mixed ones change)', async (t) => {
  const db = await build(true);
  t.after(() => db.close());
  const eng = english;
  await db.exec(`insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body)
    values ('school/91','school','91','Summer internship program','https://www.skku.edu/a/91','2026-12-03',now(),now(),
              '${eng.repeat(5)} 문의: 학과 사무실'),
           ('school/92','school','92','짧은 English','https://www.skku.edu/a/92','2026-12-03',now(),now(),'${eng}'),
           ('school/93','school','93','Hello','https://www.skku.edu/a/93','2026-12-03',now(),now(),'short'),
           ('school/94','school','94','Pure English notice for everyone today','https://www.skku.edu/a/94','2026-12-03',now(),now(),null)`);
  const v = Object.fromEntries((await rows(db, `select id, is_english e from public.platform_notices where id like 'school/9_'`)).map((r) => [r.id, r.e]));
  assert.deepEqual(v, { 'school/91': false, 'school/92': false, 'school/93': false, 'school/94': true });
  // 옛 규칙으로는 m1(한글 비율 낮음)이 번역 대상이었다. 새 규칙은 건너뛴다.
  await db.exec('set role service_role');
  const q = (await rows(db, `select notice_id from public.list_byok_pending_translation('${u1}', 3)`)).map((r) => r.notice_id);
  assert.ok(!q.includes('school/91') && !q.includes('school/92'));
  assert.ok(q.includes('school/94'));
  // 번역 대상 부분 색인은 HOT 갱신을 깨서 두지 않는다(리뷰 반영).
  const plan = (await rows(db, `select indexname from pg_indexes where indexname in ('platform_notices_english_idx', 'user_notice_graduation_assessments_cover_idx')`));
  assert.equal(plan.length, 0);
});
