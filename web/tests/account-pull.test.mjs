import assert from 'node:assert/strict';
import test from 'node:test';
import { pullDue, runPullSteps } from '../src/account-pull.ts';

test('pull is due only when ready, idle and 30 seconds after the last one', () => {
  assert.equal(pullDue(100_000, 80_000, true, false), false);
  assert.equal(pullDue(110_000, 80_000, true, false), true);
  assert.equal(pullDue(200_000, 0, false, false), false);
  assert.equal(pullDue(200_000, 0, true, true), false);
});

test('steps run one at a time, skip edited values, swallow failures', async () => {
  const log = []; let active = 0; let peak = 0;
  const step = (name, extra = {}) => ({ name, run: async () => { active++; peak = Math.max(peak, active); await Promise.resolve(); log.push(name); active--; if (extra.fail) throw new Error('x'); }, skip: extra.skip });
  const ran = await runPullSteps([step('a', { fail: true }), step('b', { skip: () => true }), step('c')], () => true);
  assert.deepEqual(ran, ['a', 'c']);
  assert.deepEqual(log, ['a', 'c']);
  assert.equal(peak, 1);
});

test('steps stop once the account changed, even in the middle', async () => {
  let account = 'a';
  const ran = await runPullSteps([
    { name: 'a', run: async () => { account = 'b'; } },
    { name: 'b', run: async () => { throw new Error('must not run'); } },
  ], () => account === 'a');
  assert.deepEqual(ran, ['a']);
});
