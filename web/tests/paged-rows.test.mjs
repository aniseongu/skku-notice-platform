import assert from 'node:assert/strict';
import test from 'node:test';
import { PAGE_ROWS, readAllRows } from '../src/paged-rows.ts';

const rows = (n) => Array.from({ length: n }, (_, i) => i);

test('reads every page until a short page, so rows past 1000 are not dropped', async () => {
  const all = rows(2345), asked = [];
  const { data, error } = await readAllRows(async (from, to) => { asked.push([from, to]); return { data: all.slice(from, to + 1), error: null }; });
  assert.equal(error, null);
  assert.equal(data.length, 2345);
  // 첫 쪽이 꽉 차면 다음 쪽들은 한 번에 요청한다(끝을 넘어선 쪽은 빈 결과).
  assert.deepEqual(asked, [[0, 999], [1000, 1999], [2000, 2999], [3000, 3999]]);
});

test('an exact multiple of the page asks once more and stops on the empty page', async () => {
  const all = rows(PAGE_ROWS * 2), asked = [];
  const { data } = await readAllRows(async (from, to) => { asked.push(from); return { data: all.slice(from, to + 1), error: null }; });
  assert.equal(data.length, PAGE_ROWS * 2);
  assert.deepEqual(asked.slice(0, 3), [0, 1000, 2000]);
});

test('an error on any page is returned and stops reading', async () => {
  const boom = new Error('boom'); let calls = 0;
  const { error } = await readAllRows(async (from, to) => { calls++; return from ? { data: null, error: boom } : { data: rows(PAGE_ROWS), error: null }; });
  assert.equal(error, boom);
  assert.ok(calls <= 4);
});

test('a server that ignores the range cannot loop forever', async () => {
  let calls = 0;
  const { data } = await readAllRows(async () => { calls++; return { data: rows(PAGE_ROWS), error: null }; });
  assert.equal(calls, 20);   // 동시 요청해도 쪽 수 상한은 그대로다
  assert.equal(data.length, PAGE_ROWS * 20);
});

test('parallel waves keep page order and content identical to a sequential read', async () => {
  const all = rows(PAGE_ROWS * 7 + 13);
  const { data } = await readAllRows(async (from, to) => {
    await new Promise((resolve) => setTimeout(resolve, from === PAGE_ROWS ? 20 : 0));   // 앞 쪽이 늦게 와도 순서는 그대로
    return { data: all.slice(from, to + 1), error: null };
  });
  assert.deepEqual(data, all);
});

test('later pages are requested at most three at a time', async () => {
  let running = 0, peak = 0;
  const all = rows(PAGE_ROWS * 9);
  await readAllRows(async (from, to) => {
    running++; peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    return { data: all.slice(from, to + 1), error: null };
  });
  assert.equal(peak, 3);
});

test('an error in a later wave keeps the rows before it and reports the error', async () => {
  const boom = new Error('boom');
  const { data, error } = await readAllRows(async (from) => from === PAGE_ROWS * 2 ? { data: null, error: boom } : { data: rows(PAGE_ROWS), error: null });
  assert.equal(error, boom);
  assert.equal(data.length, PAGE_ROWS * 2);
});

test('a known total starts the required pages together and skips the empty fourth page', async () => {
  const all = rows(2558), asked = [];
  const pending = readAllRows(async (from, to) => {
    asked.push(from);
    return { data: all.slice(from, to + 1), error: null };
  }, all.length);
  assert.deepEqual(asked, [0, 1000, 2000]);
  assert.deepEqual((await pending).data, all);
  assert.equal(asked.length, 3);
});

test('a stale count is only a concurrency hint, including at an exact page boundary', async () => {
  const all = rows(2005);
  for (const hint of [0, 998, 2000, 5100]) {
    const { data } = await readAllRows(async (from, to) => ({ data: all.slice(from, to + 1), error: null }), hint);
    assert.deepEqual(data, all);
  }
});
