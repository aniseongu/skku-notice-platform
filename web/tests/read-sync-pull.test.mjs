import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { mergeReadStates, parseReadState, readIds } from '../src/read-notices.ts';

// 같은 계정의 다른 기기에서 읽은 공지는 앱을 다시 열 때 가져오고, 외부 공고의 읽음도 계정에 올린다.
const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const method = (start) => source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4);
const code = stripTypeScriptTypes(`(class { ${['  isSyncable(', '  async pullReads('].map(method).join('\n')} })`);

function make({ rows, session = 'u', stored = [] }) {
  const run = { stored: [] };
  const Controller = new vm.Script(code).runInNewContext({
    Date, authClient: {}, mergeReadStates, parseReadState, readIds,
    loadNoticeStates: async () => ({ savedIds: new Set(), read: { v: 2, entries: rows } }),
    sessionIs: async (_c, id) => id === session,
    storeReadState: (state) => run.stored.push(state),
  });
  const app = Object.assign(new Controller(), {
    authUserId: 'u', subscriptionsEpoch: 1, stateSyncedEpoch: 1, readPulling: false, readPulledAt: 0,
    readState: { v: 2, entries: { 'a/local': 100 } }, read: ['a/local'],
    isCurrentAccount: (id, epoch) => id === 'u' && epoch === 1,
    notices: [{ id: 'school/1', source_id: 'school' }, { id: 'ext/1', source_id: 'ext' }],
    sources: [{ id: 'school', external: false }, { id: 'ext', external: true }],
  });
  return { app, run };
}

test('read state of external postings is synced, their saved state is not', () => {
  const { app } = make({ rows: {} });
  assert.equal(app.isSyncable('ext/1', 'read'), true);
  assert.equal(app.isSyncable('ext/1', 'saved'), false);
  assert.equal(app.isSyncable('ext/1'), false);
  assert.equal(app.isSyncable('school/1', 'read'), true);
  assert.equal(app.isSyncable('missing', 'read'), false);
});

test('reopening the app merges reads made on another device, keeping local ones', async () => {
  const { app, run } = make({ rows: { 'school/1': 500, 'ext/1': 600 } });
  await app.pullReads();
  assert.deepEqual([...app.read].sort(), ['a/local', 'ext/1', 'school/1']);
  assert.equal(run.stored.length, 1);
});

test('pulling waits for the first sync, runs at most every 30 seconds, and ignores another account', async () => {
  const early = make({ rows: { 'school/1': 500 } });
  early.app.stateSyncedEpoch = -1;
  await early.app.pullReads();
  assert.deepEqual(early.app.read, ['a/local']);
  const throttled = make({ rows: { 'school/1': 500 } });
  throttled.app.readPulledAt = Date.now() - 5_000;
  await throttled.app.pullReads();
  assert.deepEqual(throttled.app.read, ['a/local']);
  const switched = make({ rows: { 'school/1': 500 }, session: 'other' });
  await switched.app.pullReads();
  assert.deepEqual(switched.app.read, ['a/local']);
  assert.equal(switched.run.stored.length, 0);
  assert.equal(switched.app.readPulling, false);
});
