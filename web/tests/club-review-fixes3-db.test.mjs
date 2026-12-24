import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 반대 리뷰 재현(2026-12-24): 다른 동아리의 같은 제목이 묶임, 스스로 내린 글의 되살리기, 보이지 않는 글자로 분류 피하기.
const dir = new URL('../../supabase/migrations/', import.meta.url);
const id = (n) => `00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`;
const [admin, writer, other, third] = [1, 2, 3, 4].map(id);

async function build() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions; create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role;
    insert into auth.users(id) values ('${admin}'),('${writer}'),('${other}'),('${third}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.query('insert into public.admin_users(user_id) values ($1)', [admin]);
  return db;
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const as = async (db, user, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}'`);
  try { return await fn(); } finally { await db.exec('reset role; reset request.jwt.claim.sub'); }
};
// 승인 구조가 있으면 관리자가 올린 것으로 친다(이 시험은 게시된 뒤의 동작을 본다).
const submit = async (db, user, name, title, body = '함께해요', category = 'central') => {
  let nid = await as(db, user, async () => (await rows(db,
    'select public.club_submit_recruitment(p_club_name => $1, p_category => $2, p_deadline => null, p_always_open => true, p_apply_url => null, p_instagram_url => null, p_summary => null, p_body => $3, p_title => $4) id', [name, category, body, title]))[0].id);
  if (nid.startsWith('review/')) {
    const version = (await rows(db, 'select version from public.club_pending where id = $1', [nid]))[0].version;
    nid = await as(db, admin, async () => (await rows(db, 'select public.admin_approve_club_post($1,$2) id', [nid, version]))[0].id);
  }
  return nid;
};

test('다른 동아리의 같은 제목·마감은 묶이지 않고 같은 동아리의 중복은 계속 묶인다', async () => {
  const db = await build();
  try {
    const a = await submit(db, writer, '로봇동아리', '2026년 2학기 신입 부원 모집');
    const b = await submit(db, other, '연합모임', '2026년 2학기 신입 부원 모집', '함께해요', 'federation');
    assert.deepEqual(await rows(db, 'select id from public.notice_dup_pairs'), []);
    const keys = async () => (await rows(db, 'select id, dup_key from public.platform_notices where id in ($1,$2) order by id', [a, b])).map((row) => row.dup_key);
    assert.notEqual(...await keys());
    const c = await submit(db, third, '로봇 동아리', '2026년 2학기 신입 부원 모집', '함께해요', 'federation');
    assert.ok((await rows(db, 'select 1 from public.notice_dup_pairs where id = $1 and twin = $2', [c, a])).length, '같은 동아리 이름은 계속 묶인다');
    await db.query("update public.platform_notices set title = '로봇동아리 상시 모집 안내' where id = $1", [a]);
    assert.match((await rows(db, 'select dup_key from public.platform_notices where id = $1', [a]))[0].dup_key, /로봇동아리상시모집안내/);
  } finally { await db.close(); }
});

test('글쓴이가 스스로 내린 글은 관리자도 되살리지 못하고 목록에서도 단추가 없다', async () => {
  const db = await build();
  try {
    const a = await submit(db, writer, '로봇동아리', '로봇동아리 신입 부원 모집');
    const b = await submit(db, other, '사진동아리', '사진동아리 신입 부원 모집');
    await as(db, writer, () => db.query('select public.club_withdraw($1)', [a]));
    await as(db, admin, () => db.query("select public.admin_resolve_club_report($1,'hide')", [b]));
    await assert.rejects(as(db, admin, () => db.query("select public.admin_restore_club_post($1,'club-campus')", [a])), /club_withdrawn/);
    const list = await as(db, admin, () => rows(db, 'select notice_id, hidden, restorable from public.admin_list_new_club_posts()'));
    assert.equal(list.find((row) => row.notice_id === a)?.restorable ?? false, false);
    assert.equal(list.find((row) => row.notice_id === b).restorable, true);
    assert.equal((await as(db, admin, () => rows(db, "select public.admin_restore_club_post($1,'club-campus') ok", [b])))[0].ok, true);
  } finally { await db.close(); }
});

test('보이지 않는 글자를 지우고 띄어 쓴 낱글자도 분류한다. 한글·ZWJ 이모지·줄바꿈은 그대로다', async () => {
  const db = await build();
  try {
    const one = async (sql, value) => (await rows(db, sql, [value]))[0].v;
    const clean = (value) => one('select public.club_clean_text($1) v', value);
    const flag = (value) => one('select public.club_flag_reason($1) v', value);
    assert.equal(await clean('교\u200b회 \u202e모임\u0007\u3164 안내'), '교회 모임 안내');
    const emoji = '가족 👨\u200d👩\u200d👧 🏳\ufe0f\u200d🌈 👩🏽\u200d💻 모임\n둘째 줄';
    assert.equal(await clean(emoji), emoji);
    assert.equal(await clean('교\u200d회'), '교회');
    for (const text of ['교\u200b회', '교\u2066회\u2069', '교 회 모임', 'ＣＣＣ 모임', '선\u00ad교 동아리']) assert.equal(await flag(await clean(text)), 'religion', JSON.stringify(text));
    assert.equal(await flag('민 주 당 모임'), 'politics');
    for (const text of ['학교 회장 선출', '학교 회비 안내', '정당한 평가', '열전도 실험', '댄스 동아리']) assert.equal(await flag(text), null, text);
  } finally { await db.close(); }
});
