import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { loadMyAiWaiting } from '../src/my-notices.ts';

// "AI 확인 전"은 서버 규칙(my_ai_waiting_notices)을 따르고, 함수가 없으면 예전 추정으로 돌아간다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
const Controller = new vm.Script(stripTypeScriptTypes(`(class { ${['  judgePending(', '  private estimateWaiting(', '  private isWaiting(', '  async refreshMine('].map(method).join('\n')} })`)).runInNewContext({
  Date,
  authClient: {},
  restriction: { observed: () => false },
});
const recent = new Date(Date.now() - 3600_000).toISOString();
function make() {
  return Object.assign(new Controller(), {
    authUserId: 'u', subscriptionsEpoch: 1, aiWaiting: null, aiWaitingAt: 0, myJudgments: new Map(), liveListFields: new Set(),
    opportunitiesStatus: 'ok', refreshOpportunities() {}, userDataReady: () => true,
    aiPrefs: { aiEnabled: true }, byokStatus: { disabled: false }, aiKeys: [],
    judgement: () => undefined, isExternal: () => false, kindOf: (notice) => notice.kind ?? 'school', clubMine: new Set(),
    sharedDetail: null, subscribedShareId: null, keepReading: () => false,
  });
}

test('judgePending follows the server set, including already-judged notices waiting for other AI work', async () => {
  const app = make();
  assert.equal(app.judgePending({ id: 'a', first_seen: recent }), true);      // 아직 못 읽음: 예전 추정
  app.aiWaiting = new Set(['b']); app.aiWaitingAt = Date.now();
  assert.equal(app.judgePending({ id: 'a', first_seen: recent }), false);
  assert.equal(app.judgePending({ id: 'b', first_seen: recent }), true);
  app.judgement = () => ({ ai: {} });
  assert.equal(app.judgePending({ id: 'b', first_seen: recent }), true);      // 판정은 있고 번역·졸업요건이 남은 글
  app.aiPrefs = { aiEnabled: false };
  assert.equal(app.judgePending({ id: 'b', first_seen: recent }), true);      // 서버가 AI 설정까지 본다
  app.userDataReady = () => false;
  assert.equal(app.judgePending({ id: 'b', first_seen: recent }), false);
});

test('club posts hide only by the server set, and my own post is never hidden', () => {
  const app = make();
  const club = { id: 'c', first_seen: recent, kind: 'club' };
  assert.equal(app.isWaiting(club), false);                    // 서버 집합이 없으면 추정하지 않는다
  app.aiWaiting = new Set(); app.aiWaitingAt = 0;
  assert.equal(app.isWaiting(club), false);                    // 집합보다 늦게 나타난 글도 추정하지 않는다
  app.aiWaiting = new Set(['c']);
  assert.equal(app.isWaiting(club), true);
  app.clubMine = new Set(['c']);
  assert.equal(app.isWaiting(club), false);
});

test('refreshMine stores the server set, falls back to null when the function fails, ignores an account switch', async () => {
  const Ctl = new vm.Script(stripTypeScriptTypes(`(class { ${['  async refreshMine('].map(method).join('\n')} })`));
  let result = new Set(['x']);
  const Cls = Ctl.runInNewContext({ Date, authClient: {}, loadMyJudgments: async () => new Map(), loadMyInterests: async () => new Map(),
    loadGraduationStatuses: async () => new Map(), loadMyAiWaiting: async () => result, setTimeout: () => 0, isRestricted: () => false, restriction: { observed: () => true } });
  const app = Object.assign(new Cls(), { authUserId: 'u', subscriptionsEpoch: 1, aiWaiting: null, liveListFields: new Set(), opportunitiesStatus: 'ok' });
  await app.refreshMine('u', 1);
  assert.deepEqual([...app.aiWaiting], ['x']);
  result = null;
  await app.refreshMine('u', 1);
  assert.deepEqual([...app.aiWaiting], ['x']);                                 // 함수 실패 → 직전 집합 유지
  result = new Set(['y']);
  await app.refreshMine('other', 1);                                           // 계정이 바뀐 응답은 버린다
  await app.refreshMine('u', 2);
  assert.deepEqual([...app.aiWaiting], ['x']);
});

test('refreshMine: a first visit where one field failed retries only that field once and re-saves the list cache', async () => {
  const Ctl = new vm.Script(stripTypeScriptTypes(`(class { ${['  async refreshMine('].map(method).join('\n')} })`));
  const timers = []; const calls = { judgments: 0, graduation: 0 }; let graduationOk = false;
  const Cls = Ctl.runInNewContext({ Date, authClient: {}, loadMyJudgments: async () => { calls.judgments += 1; return new Map(); }, loadMyInterests: async () => new Map(),
    loadGraduationStatuses: async () => { calls.graduation += 1; if (!graduationOk) throw new Error('402'); return new Map([['a/1', { period: 'x' }]]); }, loadMyAiWaiting: async () => new Set(),
    setTimeout: (fn) => { timers.push(fn); return 0; }, isRestricted: () => false, restriction: { observed: () => true } });
  let saved = 0;
  const app = Object.assign(new Cls(), { authUserId: 'u', subscriptionsEpoch: 1, liveListFields: new Set(), opportunitiesStatus: 'ok', graduationStatuses: new Map(), saveCurrentListCache: () => { saved += 1; } });
  await app.refreshMine('u', 1);
  assert.equal(timers.length, 1);
  assert.equal(app.graduationStatuses.size, 0);
  graduationOk = true;
  timers.shift()(); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls, { judgments: 1, graduation: 2 }, 'only the failed field was read again');
  assert.equal(app.graduationStatuses.size, 1);
  assert.equal(saved, 1, 'cache re-saved with the badges');
  await app.refreshMine('u', 1); assert.equal(timers.length, 0, 'no second retry');
});

test('loadMyAiWaiting returns ids, and null when the rpc is missing or fails', async () => {
  const ok = { rpc: async (name) => ({ data: name === 'my_ai_waiting_notices' ? ['a/1', 'a/2', 5] : [], error: null }) };
  assert.deepEqual([...(await loadMyAiWaiting(ok))].sort(), ['a/1', 'a/2']);
  assert.equal(await loadMyAiWaiting({ rpc: async () => ({ data: null, error: { code: 'PGRST202' } }) }), null);
});

test('notices first seen after the server set use the estimate, and the estimate stops at 24 hours', () => {
  const app = make();
  const hours = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  assert.equal(app.judgePending({ id: 'a', first_seen: hours(25) }), false);              // 24시간 상한
  assert.equal(app.judgePending({ id: 'a', first_seen: hours(1), deadline: new Date(Date.now() + 5 * 3600_000).toISOString() }), false);   // 마감 24시간 안
  assert.equal(app.judgePending({ id: 'a', first_seen: hours(1), deadline: new Date(Date.now() + 3 * 86400_000).toISOString() }), true);
  app.aiWaiting = new Set(['b']); app.aiWaitingAt = Date.now() - 1800_000;
  assert.equal(app.judgePending({ id: 'old', first_seen: hours(1) }), false);             // 서버 집합보다 먼저 본 글은 집합이 정답
  assert.equal(app.judgePending({ id: 'new', first_seen: hours(0.1) }), true);            // 집합 이후의 새 글은 추정
  assert.equal(app.judgePending({ id: 'b', first_seen: hours(1) }), true);
});

test('refreshMine retry: not scheduled on a cached revisit; dropped when a newer load of that field finished', async () => {
  const Ctl = new vm.Script(stripTypeScriptTypes(`(class { ${['  async refreshMine('].map(method).join('\n')} })`));
  const timers = []; let calls = 0;
  const Cls = Ctl.runInNewContext({ Date, authClient: {}, loadMyJudgments: async () => new Map(), loadMyInterests: async () => new Map(),
    loadGraduationStatuses: async () => { calls += 1; if (calls === 1) throw new Error('x'); return new Map([['old', {}]]); }, loadMyAiWaiting: async () => new Set(),
    setTimeout: (fn) => { timers.push(fn); return 0; }, isRestricted: () => false, restriction: { observed: () => true } });
  const base = { authUserId: 'u', subscriptionsEpoch: 1, liveListFields: new Set(), opportunitiesStatus: 'ok', graduationStatuses: new Map(), saveCurrentListCache: () => {} };
  const cached = Object.assign(new Cls(), base, { cachedUsers: new Set(['u']) });
  await cached.refreshMine('u', 1);
  assert.equal(timers.length, 0, 'cached revisit: no retry');
  calls = 0;
  const app = Object.assign(new Cls(), base);
  await app.refreshMine('u', 1);                       // first visit: graduation failed → retry scheduled
  assert.equal(timers.length, 1);
  app.mineVer.graduation = (app.mineVer.graduation ?? 0) + 1;   // a newer load of that field finished meanwhile
  app.graduationStatuses = new Map([['new', {}]]);
  timers.shift()(); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([...app.graduationStatuses.keys()], ['new'], 'late retry did not overwrite newer data');
});


test('refreshMine retry: never scheduled when no 402 was seen (normal path keeps the old request count)', async () => {
  const Ctl = new vm.Script(stripTypeScriptTypes(`(class { ${['  async refreshMine('].map(method).join('\n')} })`));
  const timers = []; const calls = { graduation: 0 };
  const Cls = Ctl.runInNewContext({ Date, authClient: {}, loadMyJudgments: async () => new Map(), loadMyInterests: async () => new Map(),
    loadGraduationStatuses: async () => { calls.graduation += 1; throw new Error('404'); }, loadMyAiWaiting: async () => new Set(),
    setTimeout: (fn) => { timers.push(fn); return 0; }, isRestricted: () => false, restriction: { observed: () => false } });
  const app = Object.assign(new Cls(), { authUserId: 'u', subscriptionsEpoch: 1, liveListFields: new Set(), opportunitiesStatus: 'ok', graduationStatuses: new Map(), saveCurrentListCache() {} });
  await app.refreshMine('u', 1);
  assert.equal(timers.length, 0, 'no retry without an observed 402');
  assert.equal(calls.graduation, 1);
});
