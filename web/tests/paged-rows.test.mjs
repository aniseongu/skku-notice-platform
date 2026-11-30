import assert from 'node:assert/strict';
import test from 'node:test';
import { PAGE_ROWS, readAllRows } from '../src/paged-rows.ts';

const rows = (n) => Array.from({ length: n }, (_, i) => i);

test('reads every page until a short page, so rows past 1000 are not dropped', async () => {
  const all = rows(2345), asked = [];
  const { data, error } = await readAllRows(async (from, to) => { asked.push([from, to]); return { data: all.slice(from, to + 1), error: null }; });
  assert.equal(error, null);
  assert.equal(data.length, 2345);
  assert.deepEqual(asked, [[0, 999], [1000, 1999], [2000, 2999]]);
});

test('an exact multiple of the page asks once more and stops on the empty page', async () => {
  const all = rows(PAGE_ROWS * 2), asked = [];
  const { data } = await readAllRows(async (from, to) => { asked.push(from); return { data: all.slice(from, to + 1), error: null }; });
  assert.equal(data.length, PAGE_ROWS * 2);
  assert.deepEqual(asked, [0, 1000, 2000]);
});

test('an error on any page is returned and stops reading', async () => {
  const boom = new Error('boom'); let calls = 0;
  const { error } = await readAllRows(async (from, to) => { calls++; return from ? { data: null, error: boom } : { data: rows(PAGE_ROWS), error: null }; });
  assert.equal(error, boom);
  assert.equal(calls, 2);
});

test('a server that ignores the range cannot loop forever', async () => {
  let calls = 0;
  const { data } = await readAllRows(async () => { calls++; return { data: rows(PAGE_ROWS), error: null }; });
  assert.equal(calls, 20);
  assert.equal(data.length, PAGE_ROWS * 20);
});
