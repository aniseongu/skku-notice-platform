import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { authorName, createCommentsApi, isQeUnavailable, parseComment, parseComments, qeErrorMessage, validateCommentBody } from '../src/questions.ts';
import { AccountChanged } from '../src/team.ts';

const writeGuard = () => ({ accessToken: async () => 'checked-token', signal: new AbortController().signal });
const builder = (response) => Object.assign(Promise.resolve(response), {
  setHeader() { return this; },
  abortSignal() { return this; },
});

test('parse keeps only known fields and drops bad rows', () => {
  const c = parseComment({ id: 'q1', parent_id: null, body: '언제까지예요?', anon_no: 2, role: null, created_at: 't', mine: true, hidden: false, detached: false, user_id: 'LEAK' });
  assert.equal(c.anonNo, 2);
  assert.equal(authorName(c), '익명 2');
  assert.equal(JSON.stringify(c).includes('LEAK'), false);
  assert.equal(authorName(parseComment({ id: 'w', body: 'x', anon_no: null, role: 'writer' })), '글쓴이');
  assert.equal(authorName(parseComment({ id: 'o', body: 'x', anon_no: null, role: 'operator' })), '운영진');
  assert.equal(authorName(parseComment({ id: 'f', body: 'x', anon_no: null, role: 'former_operator' })), '이전 운영진');
  assert.equal(authorName(parseComment({ id: 'g', body: 'x', anon_no: null, role: 'former_writer' })), '이전 글쓴이');
  assert.equal(parseComments({ viewer_role: 'former_writer' }).viewerRole, null);
  assert.equal(parseComment({ id: 'q', body: 'x', anon_no: '2' }), null);
  assert.equal(parseComment({ id: 'q', body: 'x', anon_no: null, role: 'admin' }), null);
  const data = parseComments({ open: true, viewer_role: 'writer', has_operator: true, comments: [{ id: 'q', body: 'b', anon_no: 1 }, { id: 'bad' }], user_id: 'LEAK' });
  assert.deepEqual([data.open, data.viewerRole, data.hasOperator, data.comments.length], [true, 'writer', true, 1]);
  assert.equal(JSON.stringify(data).includes('LEAK'), false);
  assert.deepEqual(parseComments(null), { open: true, viewerRole: null, hasOperator: false, comments: [] });
  assert.equal(parseComments({ open: false }).open, false);
});

test('validation: visible text up to 500 characters', () => {
  assert.ok(validateCommentBody('  '));
  assert.ok(validateCommentBody('a'.repeat(501)));
  assert.equal(validateCommentBody('궁금합니다'), null);
});

test('rpc wrapper: one read per open, invalid input never sent, account switch discards the response', async () => {
  const calls = [];
  const client = { rpc: (fn, args) => { calls.push([fn, args]); return builder({ data: fn === 'qe_list_comments' ? { open: true, comments: [{ id: 'q', body: 'b', anon_no: 1 }] } : 'new-id', error: null }); } };
  const api = createCommentsApi(client);
  assert.equal((await api.listComments('n1', () => true)).comments.length, 1);
  assert.deepEqual(calls, [['qe_list_comments', { p_notice_id: 'n1' }]]);
  await api.createComment('n1', ' 댓글 ', 'p1', writeGuard(), 'operator');
  assert.deepEqual(calls.at(-1), ['qe_create_question', { p_notice_id: 'n1', p_body: '댓글', p_parent_id: 'p1', p_expected_role: 'operator' }]);
  await api.createComment('n1', '댓글', undefined, writeGuard(), null);
  assert.equal(calls.at(-1)[1].p_expected_role, 'anon');
  const before = calls.length;
  await assert.rejects(api.createComment('n1', '   ', undefined, writeGuard()), /qe_invalid_input/);
  await assert.rejects(api.editComment('p1', 'a'.repeat(501), writeGuard()), /qe_invalid_input/);
  assert.equal(calls.length, before);
  let account = 'a';
  const late = { rpc: async () => { account = 'b'; return { data: {}, error: null }; } };
  await assert.rejects(createCommentsApi(late).listComments('n1', () => account === 'a'), AccountChanged);
});

test('every write sends the checked token even if the SDK resolves a different token', async () => {
  const requests = [];
  const client = createClient('https://tests.invalid', 'test-key', {
    accessToken: async () => 'sdk-token',
    global: { fetch: async (url, init) => {
      requests.push([new URL(url).pathname.split('/').at(-1), init.headers.get('Authorization'), init.signal]);
      return Response.json('new-id');
    } },
  });
  const api = createCommentsApi(client);
  const guard = writeGuard();
  await api.createComment('n1', '댓글', undefined, guard);
  await api.editComment('p1', '수정', guard);
  await api.deletePost('p1', guard);
  await api.report('p1', guard);
  await api.blockAuthor('p1', guard);
  await api.unblock('b1', guard);
  const names = ['create_question', 'edit', 'delete', 'report', 'block_author', 'unblock'];
  assert.deepEqual(requests, names.map((name) => [`qe_${name}`, 'Bearer checked-token', guard.signal]));
});

test('block list pins the checked token and discards rows after a storage session switch', async () => {
  let token = 'account-a';
  const client = createClient('https://tests.invalid', 'test-key', {
    accessToken: async () => 'account-b',
    global: { fetch: async (_url, init) => {
      assert.equal(init.headers.get('Authorization'), 'Bearer account-a');
      token = null;
      return Response.json([{ id: 'block-a', created_at: 'date' }]);
    } },
  });
  const guard = { signal: new AbortController().signal, accessToken: async () => token };
  await assert.rejects(createCommentsApi(client).listBlocks(guard), AccountChanged);
});

test('a missing session or an account change before dispatch prevents writing', async () => {
  let calls = 0;
  const api = createCommentsApi({ rpc: () => { calls++; return builder({ data: null, error: null }); } });
  const controller = new AbortController();
  await assert.rejects(api.deletePost('p1', { signal: controller.signal, accessToken: async () => null }), AccountChanged);
  const pending = api.deletePost('p1', { signal: controller.signal, accessToken: async () => 'checked-token' });
  controller.abort();
  await assert.rejects(pending, AccountChanged);
  assert.equal(calls, 0);
});

test('errors map to one polite line; missing functions are "unavailable"', async () => {
  const api = createCommentsApi({ rpc: () => builder({ data: null, error: { message: 'qe_rate_limited', code: 'P0001' } }) });
  await assert.rejects(api.createComment('n', '댓글', undefined, writeGuard()), (e) => qeErrorMessage(e) === '요청이 너무 잦습니다. 잠시 뒤 다시 시도해 주세요');
  assert.equal(qeErrorMessage(new Error('boom')), '잠시 뒤에 다시 시도해 주세요');
  // PGRST202: 함수가 아직 없다(웹이 DB보다 먼저 나간 경우).
  assert.equal(isQeUnavailable({ code: 'PGRST202' }), true);
  assert.equal(isQeUnavailable({ code: 'PGRST205' }), false);
  assert.equal(isQeUnavailable({ code: '42P01' }), true);
  assert.equal(isQeUnavailable({ code: '42883' }), true);
  assert.equal(isQeUnavailable({ code: 'P0001', message: 'qe_limit_reached' }), false);
});

test('a removed comment is parsed without a name, and block rows keep their place label', async () => {
  const gone = parseComment({ id: 'q', body: '', anon_no: null, role: null, removed: 'deleted' });
  assert.equal(gone.removed, 'deleted');
  assert.equal(parseComment({ id: 'q', body: '', anon_no: null, role: null, removed: 'x' }), null);
  const api = createCommentsApi({ rpc: () => builder({ data: [{ id: 'b', created_at: 'd', label: '패거리' }, { id: 'c', created_at: 'd', label: null }], error: null }) });
  assert.deepEqual(await api.listBlocks(writeGuard()), [{ id: 'b', createdAt: 'd', label: '패거리' }, { id: 'c', createdAt: 'd' }]);
});
