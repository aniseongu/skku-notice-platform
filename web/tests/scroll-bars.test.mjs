import test from 'node:test';
import assert from 'node:assert/strict';
import { nextBars, TOP_ZONE } from '../src/scroll-bars.ts';

const MAX = 3000;
const run = (ys, canHide = true, start = { bars: 'top', y: 0, travel: 0 }) =>
  ys.reduce((state, y) => nextBars(state, y, MAX, canHide), start);

test('내리면 숨고 조금만 올려도 돌아온다', () => {
  const down = run([60, 120, 200]);
  assert.equal(down.bars, 'hidden');
  assert.equal(run([195], true, down).bars, 'hidden');
  assert.equal(run([190], true, down).bars, 'float');
});

test('맨 위 구간에서는 늘 보이고 작은 흔들림에는 숨지 않는다', () => {
  assert.equal(run([40, TOP_ZONE]).bars, 'float');
  assert.equal(run([0]).bars, 'top');
  const shown = { bars: 'float', y: 500, travel: -5 };
  assert.equal(run([510, 505, 515], true, shown).bars, 'float');
});

test('위아래 고무줄 튕김에서 상태가 바뀌지 않는다', () => {
  const bottom = run([2900, MAX]);
  assert.equal(bottom.bars, 'hidden');
  assert.equal(run([MAX + 80, MAX + 20, MAX, MAX - 0.5], true, bottom).bars, 'hidden');
  assert.equal(run([-60, -10, 0]).bars, 'top');
});

test('화면 높이가 바뀌어 맨 아래가 당겨져도 돌아오지 않는다', () => {
  const bottom = run([2900, MAX]);
  assert.equal(nextBars(bottom, MAX - 60, MAX - 60, true).bars, 'hidden');
});

test('숨길 수 없는 때에는 내려도 보인다', () => {
  assert.equal(run([200, 600, 900], false).bars, 'float');
});
