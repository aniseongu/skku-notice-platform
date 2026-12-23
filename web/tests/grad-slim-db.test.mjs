import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';
import { displayStatus, jobNote, missingNote, parseAssessment, reasonOf } from '../src/graduation-assessment.ts';

// 20261223300000_grad_slim.sql: 학과 해당 없음 행만 줄이고, 화면 값·updated_at·다른 행은 그대로.
const SLIM = '20261223300000_grad_slim.sql';
const A = '00000000-0000-0000-0000-00000000000a';
const track = (status, label, extra = {}) => ({ status, rule_version: 'r', label, checks: [], unknowns: [], after_completion: [], notes: [], sources: [{ title: '지침', url: 'https://example.com' }], ...extra });
const facts = {
  organization_name: '(주)예시', organization_type: 'incorporated_company', work_mode: 'full_time', start_date: '2026-12-21', end_date: '2027-02-28',
  explicitly_stated_hours: null, daily_hours: 8, duration_days: null, task_category: 'software_qa', roles: ['테스트'], tasks: [], missing_fields: ['근무 시간'],
  evidence: [{ field: 'work_mode', quote: '전일제' }, { field: 'tasks', quote: '자동화' }, { field: 'period', quote: '두 달' }, { field: 'tasks', quote: '검증' }],
};
const p3 = track('CONDITIONAL', '학교 신3품', { checks: [{ rule_id: '3P-HOURS', result: 'pass', note: '약 400시간이라 인정될 수 있어요' }], after_completion: ['3P-EVIDENCE'] });
const rows = {
  na: ['READY', track('NOT_APPLICABLE', '학과 졸업 인턴십 해당 없음', { notes: ['주전공이 아니에요'] }), p3, facts],
  both: ['PENDING', track('NOT_APPLICABLE', '학과 졸업 인턴십 해당 없음'), track('NOT_APPLICABLE', '학교 신3품 인턴십 선택 안 함', { notes: ['n'] }), { ...facts, evidence: [] }],
  other: ['READY', track('LIKELY', '가능'), track('NOT_APPLICABLE', '선택 안 함'), facts],
  empty: ['PENDING', null, null, null],
};

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${A}');`);
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql') && n < SLIM).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into platform_sources(id,name,url,external) values ('ext','외부','https://linkareer.com/list',true)`);
  for (const [no, [id, [status, ...json]]] of Object.entries(rows).entries()) {
    await db.query(`insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body,fetched_at)
      values ($1,'ext',$2,'개발 인턴 모집 공고예요','https://linkareer.com/1',current_date,now(),'본문',now())`, [`ext/${no + 1}`, String(no + 1)]);
    await db.query(`insert into user_notice_graduation_assessments(user_id,notice_id,status,department,university_3p,facts) values ($1,$2,$3,$4,$5,$6)`,
      [A, `ext/${no + 1}`, status, ...json.map((v) => (v ? JSON.stringify(v) : null))]);
  }
  return { db, sql: await readFile(new URL(SLIM, dir), 'utf8') };
}

const snapshot = async (db) => Object.fromEntries((await db.query(`select notice_id, status, ai_status, department, university_3p, facts,
  department::text d, university_3p::text u, facts::text f, updated_at::text at, xmin::text v
  from user_notice_graduation_assessments order by notice_id`)).rows.map((r) => [Object.keys(rows)[Number(r.notice_id.split('/')[1]) - 1], r]));
const summary = async (db) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${A}'`);
  try { return (await db.query('select * from my_graduation_statuses(null) order by notice_id')).rows; } finally { await db.exec('reset role'); }
};
const shown = (row) => {
  const a = parseAssessment(row);
  const view = (t) => t && { status: displayStatus(t), reason: reasonOf(t), job: jobNote(t) };
  return { state: a.state, ai: a.aiStatus, dept: view(a.department), p3: view(a.university3p), facts: a.facts, missing: missingNote(a) };
};

test('compacts not-applicable rows only, keeps what the screen shows and updated_at, and is idempotent', async () => {
  const { db, sql } = await setup();
  try {
    const before = await snapshot(db);
    const listBefore = await summary(db);
    await db.exec(sql);
    const after = await snapshot(db);

    for (const id of ['other', 'empty']) assert.deepEqual(after[id], before[id], `${id} is untouched`);
    assert.deepEqual(after.na.department, { status: 'NOT_APPLICABLE', label: '학과 졸업 인턴십 해당 없음' });
    assert.deepEqual(after.both.university_3p, { status: 'NOT_APPLICABLE', label: '학교 신3품 인턴십 선택 안 함' });
    const { sources, rule_version, ...kept } = p3;
    assert.deepEqual(after.na.university_3p, kept);
    assert.deepEqual(after.na.facts.evidence.map((e) => e.quote), ['자동화', '검증'], 'only task quotes, in order');
    assert.equal('daily_hours' in after.na.facts, true);
    assert.equal('duration_days' in after.na.facts, false);
    for (const id of ['na', 'both']) {
      assert.equal(after[id].at, before[id].at, 'updated_at unchanged');
      assert.deepEqual(shown(after[id]), shown(before[id]), 'same screen');
    }
    assert.deepEqual(await summary(db), listBefore);

    await db.exec(sql);
    assert.deepEqual(await snapshot(db), after, 'second run rewrites nothing (same xmin)');
    await db.exec(`update user_notice_graduation_assessments set updated_at = now() - interval '1 day' where notice_id = 'ext/1'`);
    assert.equal((await db.query(`select updated_at > now() - interval '1 minute' f from user_notice_graduation_assessments where notice_id='ext/1'`)).rows[0].f, true, 'trigger is back on');
  } finally { await db.close(); }
});
