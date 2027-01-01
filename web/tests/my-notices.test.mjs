import assert from 'node:assert/strict';
import test from 'node:test';
import { clearAccountQueries } from '../src/account-queries.ts';
import { asJudgement, loadMyInterests, loadMyJudgments } from '../src/my-notices.ts';

function client({ judgments = [], interests = [], error = null } = {}) {
  const asked = [];
  return { asked,
    from: (table) => { const q = { table }; const c = { select: () => c, eq: (k, v) => { (q.eq ??= {})[k] = v; return c; }, order: () => c,
      limit: async (n) => { asked.push({ ...q, limit: n }); return { data: judgments, error }; },
      range: async (from, to) => { asked.push({ ...q, range: [from, to] }); return { data: error ? null : judgments.slice(from, to + 1), error }; } }; return c; },
    rpc: async (name, args) => { asked.push({ rpc: name, args }); return { data: interests, error }; } };
}

test('my judgments become the original judgement shape and bad rows are dropped', async () => {
  await clearAccountQueries('user-a');
  const c = client({ judgments: [
    { notice_id: 'a/1', verdict: 'relevant', reason: '대상입니다', model: 'm', deadline: '2026-11-10T05:00:00Z', deadline_kind: '마감' },
    { notice_id: 'a/2', verdict: 'maybe', reason: '확인이 필요합니다', model: 'm', deadline: null, deadline_kind: null },
    { notice_id: 'a/3', verdict: 'weird', reason: 'x', model: 'm' },
    { notice_id: 'a/4', verdict: 'relevant', reason: '   ', model: 'm' },
    { notice_id: 5, verdict: 'relevant', reason: 'x', model: 'm' },
  ] });
  const map = await loadMyJudgments(c, 'user-a');
  assert.deepEqual([...map.keys()], ['a/1', 'a/2']);
  assert.equal(map.get('a/1').deadlineKind, '마감');
  assert.deepEqual(c.asked[0].eq, { user_id: 'user-a' }, 'only my own rows are asked for');
  assert.deepEqual(asJudgement(map.get('a/2')).ai, { verdict: 'maybe', reason: '확인이 필요합니다', model: 'm' });
  assert.equal(asJudgement(map.get('a/2')).notified, false);
  await clearAccountQueries('user-a');
  await assert.rejects(loadMyJudgments(client({ error: new Error('boom') }), 'user-a'));
});

test('every judgment is loaded even past the 1000-row page size (server max rows)', async () => {
  await clearAccountQueries('user-a');
  const judgments = Array.from({ length: 2345 }, (_, i) => ({ notice_id: `a/${i}`, verdict: 'relevant', reason: '대상입니다', model: 'm', deadline: null, deadline_kind: null }));
  const c = client({ judgments });
  const map = await loadMyJudgments(c, 'user-a');
  assert.equal(map.size, 2345, 'older judgments past the first page are not dropped');
  assert.ok(map.has('a/2344'));
  assert.deepEqual(c.asked.map((a) => a.range), [[0, 999], [1000, 1999], [2000, 2999], [3000, 3999]]);
  assert.ok(c.asked.every((a) => a.eq?.user_id === 'user-a'));
});

test('my interests map notice ids to the keywords found by the server', async () => {
  const c = client({ interests: [{ notice_id: 'a/1', words: ['장학', '인턴'] }, { notice_id: 'a/2', words: [] }, { notice_id: 3, words: ['x'] }, { notice_id: 'a/4', words: 'oops' }] });
  const map = await loadMyInterests(c);
  assert.deepEqual([...map], [['a/1', ['장학', '인턴']], ['a/2', []]]);
  assert.deepEqual(c.asked[0], { rpc: 'my_notice_interests', args: { p_limit: 300 } });
});
