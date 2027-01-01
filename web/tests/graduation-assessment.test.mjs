import assert from 'node:assert/strict';
import test from 'node:test';
import { AFTER_COMPLETION, inquiryText, missingNote, isInternshipNotice, isSoftwareOriginal, loadGraduation, parseAssessment, requestGraduation, STATUS_TEXT } from '../src/graduation-assessment.ts';

const track = (status, extra = {}) => ({ status, label: '라벨', checks: [{ rule_id: 'DEPT-WORK', result: 'pass', note: '업무 확인' }], unknowns: ['법인 여부'], after_completion: ['DEPT-EVALUATION'], notes: [], ...extra });

test('a pending row has no result and a ready row parses both tracks independently', () => {
  assert.equal(parseAssessment(null), null);
  assert.equal(parseAssessment({ status: 'PENDING', department: null }).state, 'pending');
  const ready = parseAssessment({ status: 'READY', ai_status: 'used', department: track('LIKELY'), university_3p: track('NOT_ELIGIBLE'), facts: { organization_name: '(주)예시', work_mode: 'full_time', start_date: '2026-12-21', end_date: '2027-02-28', explicitly_stated_hours: null, task_category: 'software_qa', missing_fields: ['법인 여부'] } });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.department.status, 'LIKELY');
  assert.equal(ready.university3p.status, 'NOT_ELIGIBLE');
  assert.equal(ready.facts.organizationName, '(주)예시');
});

test('a tampered row cannot inject unknown statuses, markup-like control characters or too many items', () => {
  const parsed = parseAssessment({ status: 'READY', department: track('APPROVED'), university_3p: track('CONDITIONAL', { notes: ['a\u0000b', ...Array(40).fill('x')], unknowns: 'bad' }) });
  assert.equal(parsed.department, null);
  assert.equal(parsed.university3p.notes.length, 12);
  assert.ok(!parsed.university3p.notes[0].includes('\u0000'));
  assert.deepEqual(parsed.university3p.unknowns, []);
});

test('no status text claims an approval and every after-completion rule has plain text', () => {
  assert.ok(Object.values(STATUS_TEXT).every((label) => !/인정 완료|합격|승인됨/.test(label)));
  for (const id of ['DEPT-EVALUATION', 'DEPT-WORK-COMMITTEE', 'DEPT-COMPANY-DOCS', 'DEPT-LAB-DOCS', 'DEPT-DEADLINE', 'DEPT-OTHER-APPROVAL', '3P-EVIDENCE', '3P-APPLICATION']) assert.ok(AFTER_COMPLETION[id]);
});

test('only a software-department original major sees the check, and only on internship notices', () => {
  const sw = { college: '소프트웨어융합대학', department: '소프트웨어학과' };
  const biz = { college: '경영대학', department: '경영학과' };
  assert.equal(isSoftwareOriginal({ programs: [sw] }), true);
  assert.equal(isSoftwareOriginal({ programs: [biz, sw] }), false);
  assert.equal(isSoftwareOriginal({ programs: [] }), false);
  assert.equal(isInternshipNotice({ title: '수강 안내' }, false), false);
  assert.equal(isInternshipNotice({ title: '에이비씨 2026 겨울 현장실습 모집' }, false), true);
  assert.equal(isInternshipNotice({ title: '채용' }, true), true);
  assert.equal(isInternshipNotice({ title: '공지', source_id: 'skku-career-intern' }, false), true);
});

test('the inquiry text carries posting facts but no personal data', () => {
  const text = inquiryText('개발 인턴', { organizationName: '(주)예시', workMode: 'full_time', startDate: '2026-12-21', endDate: '2027-02-28', hours: null, taskCategory: 'software_qa', missing: [] });
  assert.match(text, /제28조/);
  assert.match(text, /\(주\)예시/);
  assert.match(text, /전일제/);
  assert.ok(!/학번|이메일|입학/.test(text));
});

test('requesting inserts only the request columns and loading reads only the own row', async () => {
  let written; const filters = [];
  const client = { from: () => ({
    insert: async (value) => { written = value; return { error: null }; },
    select: () => ({ eq(key, val) { filters.push([key, val]); return this; }, maybeSingle: async () => ({ data: null, error: null }) }),
  }) };
  await requestGraduation(client, 'u1', 'n1');
  assert.deepEqual(Object.keys(written).sort(), ['notice_id', 'requested_at', 'status', 'user_id']);
  assert.equal(written.status, 'PENDING');
  assert.equal(await loadGraduation(client, 'u1', 'n1'), null);
  assert.deepEqual(filters, [['user_id', 'u1'], ['notice_id', 'n1']]);
});

test('requesting again updates only status and requested_at (never upsert, which the column grants reject)', async () => {
  let updated; const eqs = [];
  const client = { from: () => ({
    insert: async () => ({ error: { code: '23505' } }),
    update: (value) => { updated = value; return { eq(key, val) { eqs.push([key, val]); return eqs.length === 2 ? Promise.resolve({ error: null }) : this; } }; },
  }) };
  await requestGraduation(client, 'u1', 'n1');
  assert.deepEqual(Object.keys(updated).sort(), ['requested_at', 'status']);
  assert.deepEqual(eqs, [['user_id', 'u1'], ['notice_id', 'n1']]);
  const failing = { from: () => ({ insert: async () => ({ error: { code: '42501' } }) }) };
  await assert.rejects(() => requestGraduation(failing, 'u1', 'n1'));
});

test('an automatic request never turns an existing (READY) row back into PENDING', async () => {
  let updated = false;
  const client = { from: () => ({
    insert: async () => ({ error: { code: '23505' } }),
    update: () => { updated = true; return { eq() { return Promise.resolve({ error: null }); } }; },
  }) };
  assert.equal(await requestGraduation(client, 'u1', 'n1', { ifAbsent: true }), false);   // 다른 탭이 먼저 만든 행은 그대로 둔다
  assert.equal(updated, false);
  const fresh = { from: () => ({ insert: async () => ({ error: null }) }) };
  assert.equal(await requestGraduation(fresh, 'u1', 'n1', { ifAbsent: true }), true);
});

import { visibleTracks, threePAnswer, threePFields, shortReason, reasonOf } from '../src/graduation-assessment.ts';
const SW_PROGRAMS = [{ college: '소프트웨어융합대학', department: '소프트웨어학과' }];
const flags = (over = {}) => ({ programs: SW_PROGRAMS, deptInternshipDone: null, university3pInternshipDone: null, university3pInternshipSelected: null, ...over });

test('채우지 않은 요건만 공지에 보여 준다', () => {
  assert.deepEqual(visibleTracks(flags()), { dept: true, p3: true });
  assert.deepEqual(visibleTracks(flags({ university3pInternshipDone: true })), { dept: true, p3: false });
  assert.deepEqual(visibleTracks(flags({ deptInternshipDone: true })), { dept: false, p3: true });
  assert.deepEqual(visibleTracks(flags({ deptInternshipDone: true, university3pInternshipDone: true })), { dept: false, p3: false });
  assert.deepEqual(visibleTracks(flags({ university3pInternshipSelected: false })), { dept: true, p3: false });
});

test('소프트웨어학과 원전공이 아니면 학과 판정은 보이지 않는다', () => {
  assert.deepEqual(visibleTracks(flags({ programs: [{ college: '경영대학', department: '경영학과' }] })), { dept: false, p3: true });
  assert.deepEqual(visibleTracks(flags({ programs: [{ college: '경영대학', department: '경영학과' }, ...SW_PROGRAMS] })), { dept: false, p3: true });
});

test('신3품 인턴십 답은 채움·선택 여부로 오간다', () => {
  for (const answer of ['done', 'todo', 'no']) assert.equal(threePAnswer(threePFields(answer)), answer);
  assert.equal(threePAnswer({ university3pInternshipDone: null, university3pInternshipSelected: null }), null);
  assert.equal(threePFields('done').university3pInternshipSelected, true);
  assert.equal(threePFields('no').university3pInternshipDone, false);
});

test('이유는 이름 표기와 규정 설명을 떼고 첫 문장만 남긴다', () => {
  assert.equal(shortReason('학과 졸업 인턴십: 공고에서 확인되지 않은 조건이 있습니다'), '공고에서 확인되지 않은 조건이 있습니다');
  assert.equal(shortReason('기관 종류를 확인하지 못했습니다. 기타 기관은 수행 전에 졸업평가위원회 심의가 필요합니다'), '기관 종류를 확인하지 못했습니다');
  assert.equal(shortReason('근무 시간을 공고에서 확인하지 못했습니다'), '근무 시간을 공고에서 확인하지 못했습니다');
  const track = { status: 'NEEDS_REVIEW', label: '확인 필요', checks: [{ ruleId: 'a', result: 'unknown', note: '기관 종류를 확인하지 못했습니다. 기타 기관은 심의가 필요합니다' }], unknowns: [], afterCompletion: [], notes: [] };
  assert.equal(reasonOf(track), '기관 종류를 확인하지 못했습니다');
});

import { isInternshipNotice as isIntern2, badgeOf as badgeOf2 } from '../src/graduation-assessment.ts';
test('행정 안내는 인턴 공고가 아니고 회사 이름이 있는 학교 글만 대상이다', () => {
  assert.equal(isIntern2({ title: '[인턴십] 서류 제출 안내 - 2027년 2월(동계) 졸업 예정자 중 미제출자 대상' }, false), false);
  assert.equal(isIntern2({ title: '3품 인턴십 인증 신청 절차 안내' }, false), false);
  assert.equal(isIntern2({ title: '넷마블네오 AI 인턴 모집' }, false), true);
  assert.equal(isIntern2({ title: '인턴 모집' , source_id: 'skku-career-intern' }, false), true);
  assert.equal(isIntern2({ title: '인턴 서류 제출 안내', source_id: 'skku-career-intern' }, false), false);
  assert.equal(isIntern2({ title: '장학금 안내' }, true), true);
});
test('표지는 보이는 영역의 판정만 합친다', () => {
  const all = { dept: true, p3: true };
  assert.equal(badgeOf2({ dept: 'NOT_ELIGIBLE', p3: 'LIKELY' }, all), 'ok');
  assert.equal(badgeOf2({ dept: 'NOT_ELIGIBLE', p3: 'LIKELY' }, { dept: true, p3: false }), 'no');
  assert.equal(badgeOf2({ dept: 'NEEDS_REVIEW', p3: 'NOT_ELIGIBLE' }, all), 'review');
  assert.equal(badgeOf2(undefined, all), 'review');
});

import { gradParts } from '../src/graduation-assessment.ts';
test('졸업요건 결과는 영역별로 한 묶음으로 적고, 확인 필요·해당 없음 글에는 적지 않는다', () => {
  const all = { dept: true, p3: true };
  const st = (dept, p3) => ({ dept, p3 });
  assert.deepEqual(gradParts(st('LIKELY', 'CONDITIONAL'), all, 'relevant').map((p) => `${p.name} ${p.met ? '충족' : '미달'}`), ['3품 인턴십 충족', '솦 인턴십 충족']);
  assert.deepEqual(gradParts(st('NOT_ELIGIBLE', 'LIKELY'), all, null).map((p) => `${p.name} ${p.met ? '충족' : '미달'}`), ['3품 인턴십 충족', '솦 인턴십 미달']);
  assert.deepEqual(gradParts(st('NEEDS_REVIEW', 'NOT_APPLICABLE'), all, 'relevant'), []);
  assert.deepEqual(gradParts(st('LIKELY', 'LIKELY'), { dept: false, p3: true }, 'relevant').map((p) => p.key), ['p3']);
  assert.deepEqual(gradParts(st('LIKELY', 'LIKELY'), all, 'not_relevant'), []);
  assert.deepEqual(gradParts(undefined, all, 'relevant'), []);
});

import { visibleTracks as vt, gradParts as gp } from '../src/graduation-assessment.ts';
test('솦 인턴십은 소프트웨어학과 원전공이 아니면(복수전공 포함) 화면에 나오지 않는다', () => {
  const sw = { college: '소프트웨어융합대학', department: '소프트웨어학과' };
  const biz = { college: '경영대학', department: '경영학과' };
  const base = { deptInternshipDone: false, university3pInternshipDone: false, university3pInternshipSelected: true };
  assert.equal(vt({ ...base, programs: [sw] }).dept, true);
  assert.equal(vt({ ...base, programs: [biz] }).dept, false);
  assert.equal(vt({ ...base, programs: [biz, sw] }).dept, false);      // 복수전공은 졸업평가 항목이 아니다
  const tracks = vt({ ...base, programs: [biz, sw] });
  const parts = gp({ dept: 'LIKELY', p3: 'LIKELY' }, tracks, 'relevant');
  assert.deepEqual(parts.map((p) => p.key), ['p3']);                  // 목록·상세 라벨에도 3품만 나온다
});

test('확인할 것이 없고 통과한 검사만 있으면 조건부여도 가능으로 보이고 이유는 통과한 근거다', async () => {
  const { displayStatus, reasonOf } = await import('../src/graduation-assessment.ts');
  const track = (status, checks) => ({ status, label: '학교 신3품 인턴십: 가능성이 있지만 승인과 증빙이 남아 있습니다', checks, unknowns: [], afterCompletion: [], notes: [] });
  const pass = { ruleId: '3P-HOURS', result: 'pass', note: '근무 기간으로 계산하면 약 428시간입니다(실제 인정은 출근 기록 기준입니다)' };
  const done = track('CONDITIONAL', [pass]);
  assert.equal(displayStatus(done), 'LIKELY');
  assert.equal(reasonOf(done), '근무 기간으로 계산하면 약 428시간입니다');
  assert.equal(displayStatus(track('CONDITIONAL', [pass, { ruleId: 'X', result: 'unknown', note: '확인 못 했습니다' }])), 'CONDITIONAL');
  assert.equal(displayStatus(track('NOT_ELIGIBLE', [{ ruleId: 'X', result: 'fail', note: '안 됩니다' }])), 'NOT_ELIGIBLE');
});

test('목록 표지는 상세와 같은 기준이다: 조건부라도 확인할 것이 남으면 확인 필요, 통과한 검사뿐이면 가능', async () => {
  const { loadGraduationStatuses, gradParts } = await import('../src/graduation-assessment.ts');
  const rows = [
    { notice_id: 'a', department: { status: 'CONDITIONAL', checks: [{ result: 'pass' }, { result: 'unknown' }] }, university_3p: { status: 'CONDITIONAL', checks: [{ result: 'unknown' }] }, facts: null },
    { notice_id: 'b', department: { status: 'LIKELY', checks: [] }, university_3p: { status: 'CONDITIONAL', checks: [{ result: 'pass' }] }, facts: null },
  ];
  // 서버 요약(my_graduation_statuses)이 같은 계산을 하므로 클라이언트 계산(listStatus)으로 행 요약을 만들어 같은 경로에 넣는다.
  const { listStatus } = await import('../src/graduation-assessment.ts');
  const summary = rows.map((r) => ({ notice_id: r.notice_id, ready: true, dept: listStatus(r.department), p3: listStatus(r.university_3p), has_facts: false, updated_at: '2026-12-17T00:00:00Z' }));
  const query = { order: () => query, range: async (from, to) => ({ data: summary.slice(from, to + 1), error: null }) };
  const { clearAccountQueries } = await import('../src/account-queries.ts');
  await clearAccountQueries('u');
  const map = await loadGraduationStatuses({ rpc: () => query }, 'u');
  assert.deepEqual([map.get('a').dept, map.get('a').p3], ['NEEDS_REVIEW', 'NEEDS_REVIEW']);
  assert.deepEqual([map.get('b').dept, map.get('b').p3], ['LIKELY', 'LIKELY']);
  assert.deepEqual(gradParts(map.get('a'), { dept: true, p3: true }), []);
  assert.equal(gradParts(map.get('b'), { dept: true, p3: true }).every((part) => part.met), true);
});

test('가능한 이유는 수치만이 아니라 기준과 결론까지 말하고, 안 되는 이유도 같다', async () => {
  const { reasonOf } = await import('../src/graduation-assessment.ts');
  const track = (status, checks) => ({ status, label: '학교 신3품 인턴십: 가능성이 있지만 승인과 증빙이 남아 있습니다', checks, unknowns: [], afterCompletion: [], notes: [] });
  const ok = track('CONDITIONAL', [{ ruleId: '3P-HOURS', result: 'pass', note: '근무 기간으로 계산하면 약 1024시간이라 기준(280시간)을 넘어서 인정될 수 있습니다(실제 인정은 출근 기록 기준입니다)' }]);
  assert.equal(reasonOf(ok), '근무 기간으로 계산하면 약 1024시간이라 기준(280시간)을 넘어서 인정될 수 있습니다');
  const no = track('NOT_ELIGIBLE', [{ ruleId: '3P-HOURS', result: 'fail', note: '근무 기간으로 계산하면 약 120시간이라 기준(280시간)에 못 미쳐서 인정되기 어렵습니다' }]);
  assert.match(reasonOf(no), /기준\(280시간\)에 못 미쳐서 인정되기 어렵습니다/);
});

test('가능의 이유는 같은 말을 되풀이하지 않고 기간·시간 근거를 보인다(판정이 LIKELY여도 같다)', async () => {
  const { reasonOf } = await import('../src/graduation-assessment.ts');
  const dept = { status: 'LIKELY', label: '학과 졸업 인턴십 인정 가능성이 높습니다', unknowns: [], afterCompletion: [], notes: [], checks: [
    { ruleId: 'DEPT-CORPORATE', result: 'pass', note: '기업·연구소 공고라 법인으로 봤습니다' },
    { ruleId: 'DEPT-COMPANY-FT', result: 'pass', note: '전일제 90일이라 기준(4주, 28일)을 넘어서 인정될 수 있습니다' },
    { ruleId: 'DEPT-WORK', result: 'pass', note: '공고의 담당 업무가 학과가 정한 SW 업무 분야로 보입니다' },
  ] };
  assert.equal(reasonOf(dept), '전일제 90일이라 기준(4주, 28일)을 넘어서 인정될 수 있습니다');
  assert.equal(reasonOf({ ...dept, checks: [] }), '학과 졸업 인턴십 인정 가능성이 높습니다');   // 근거가 없으면 판정 문장
});

test('학과 요건에는 관련 있어 보이는 직무 이름을 한 문장으로 덧붙이고, 맞지 않는 경우는 덧붙이지 않는다', async () => {
  const { jobNote } = await import('../src/graduation-assessment.ts');
  const track = (result, note) => ({ status: 'LIKELY', label: 'x', unknowns: [], afterCompletion: [], notes: [], checks: [{ ruleId: 'DEPT-WORK', result, note }] });
  assert.equal(jobNote(track('pass', '여러 직무 중 ‘백엔드 개발’ 직무가 학과가 정한 SW 업무 분야로 보입니다(심의는 따로 있습니다)')), '여러 직무 중 ‘백엔드 개발’ 직무가 학과가 정한 SW 업무 분야로 보입니다');
  assert.equal(jobNote(track('fail', '공고의 담당 업무가 IT·SW와 거리가 있습니다')), '');
  assert.equal(jobNote({ ...track('pass', 'x'), checks: [] }), '');
});


test('missing facts note does not blame the notice for what AI has not checked yet', () => {
  const facts = { missing: ['근무 형태', '담당 업무'] };
  // 사용자 제보(2026-12-05): 한도로 AI가 못 돌았는데 "공고에 없어 확인하지 못한 내용: 근무 형태, 담당 업무"가 함께 보였다.
  assert.equal(missingNote({ aiStatus: 'limit', facts }), '');
  assert.equal(missingNote({ aiStatus: 'used', facts }), '공고에 없어 확인하지 못한 내용: 담당 업무');
  assert.equal(missingNote({ aiStatus: 'no_key', facts: { missing: ['기관 종류', '담당 업무'] } }), '아직 확인하지 못한 내용: 기관 종류');
  assert.equal(missingNote({ aiStatus: null, facts: null }), '');
});

test('a department-board posting uses the department as its reason while unverified duties stay out of the short result', async () => {
  const { reasonOf, jobNote } = await import('../src/graduation-assessment.ts');
  const { department } = parseAssessment({ status: 'READY', department: track('LIKELY', { checks: [
    { rule_id: 'DEPT-BOARD-RECRUITMENT', result: 'pass', note: '소프트웨어학과에서 게시한 인턴 모집입니다' },
    { rule_id: 'DEPT-COMPANY-FT', result: 'pass', note: '전일제 90일입니다' },
    { rule_id: 'DEPT-WORK', result: 'unknown', note: '실제 담당 업무를 공고에서 확인하지 못했습니다' },
  ] }) });
  assert.equal(reasonOf(department), '소프트웨어학과에서 게시한 인턴 모집입니다');
  assert.equal(jobNote(department), '');
  assert.equal(jobNote({ ...department, checks: department.checks.map(c =>
    c.ruleId === 'DEPT-WORK' ? { ...c, result: 'pass', note: 'AI 학습 업무입니다' } : c) }), 'AI 학습 업무입니다');
});

test('동아리·학회 모집 글은 제목에 인턴이 있어도 졸업요건을 보이지 않는다', () => {
  for (const source_id of ['club-campus', 'club-federation']) {
    assert.equal(isInternshipNotice({ title: '[학회] 리서치 인턴 모집', source_id }, false), false, source_id);
  }
  assert.equal(isInternshipNotice({ title: '리서치 인턴 모집', source_id: 'cse-notice' }, false), true);
});
