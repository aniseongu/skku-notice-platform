import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlow } from '../src/admin/admin-flow.ts';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 동시에 도는 호출 수를 세는 가짜 조회. */
function tracker() {
  const state = { active: 0, peak: 0, order: [] };
  const call = (name, ms = 5, fail = false) => async () => {
    state.active += 1; state.peak = Math.max(state.peak, state.active); state.order.push(name);
    await wait(ms); state.active -= 1;
    if (fail) throw new Error(name);
  };
  return { state, call };
}

test('a cycle runs its steps in order, one at a time', async () => {
  const flow = createFlow();
  const { state, call } = tracker();
  await flow.cycle([call('status'), call('overview'), call('more'), call('charts')]);
  assert.deepEqual(state.order, ['status', 'overview', 'more', 'charts']);
  assert.equal(state.peak, 1);
});

test('a refresh or timer tick during a running cycle is skipped, not overlapped', async () => {
  const flow = createFlow();
  const { state, call } = tracker();
  const first = flow.cycle([call('status', 20), call('more', 20)]);
  const results = await Promise.all([flow.cycle([call('x')]), flow.cycle([call('y')]), first]);
  assert.deepEqual(results, [false, false, true]);
  assert.deepEqual(state.order, ['status', 'more']);
  assert.equal(state.peak, 1);
  assert.equal(await flow.cycle([call('next')]), true);   // 끝난 뒤에는 다시 돈다
});

test('range changes and live polls queue behind a running cycle (never overlap) and the poll yields while busy', async () => {
  const flow = createFlow();
  const { state, call } = tracker();
  const cycle = flow.cycle([call('status', 15), call('charts', 15)]);
  assert.equal(flow.busy(), true);
  const range = flow.enqueue(call('range', 5));
  await Promise.all([cycle, range]);
  assert.deepEqual(state.order, ['status', 'charts', 'range']);
  assert.equal(state.peak, 1);
  assert.equal(flow.peak(), 1);
  assert.equal(flow.busy(), false);
});

test('a failing step does not stop the next steps or leave the cycle stuck', async () => {
  const flow = createFlow();
  const { state, call } = tracker();
  await flow.cycle([call('status', 1, true), call('more')]);
  assert.deepEqual(state.order, ['status', 'more']);
  assert.equal(await flow.cycle([call('again')]), true);
  await assert.rejects(flow.enqueue(call('boom', 1, true)));
  assert.equal(flow.busy(), false);
  assert.equal(await flow.cycle([call('after')]), true);
});

test('sustained 1-minute ticks with a slow cycle never run more than one request at once', async () => {
  const flow = createFlow();
  const { state, call } = tracker();
  const ticks = [];
  for (let i = 0; i < 6; i += 1) { ticks.push(flow.cycle([call('s', 12), call('o', 12), call('m', 12)])); await wait(8); }
  await Promise.all(ticks);
  assert.equal(state.peak, 1);
});
