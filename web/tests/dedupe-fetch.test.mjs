import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeFetch } from '../src/dedupe-fetch.ts';

function counted(body = 'ok') {
  let calls = 0; let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetcher = async () => { calls += 1; await gate; return new Response(body); };
  return { fetcher, release: () => release(), calls: () => calls };
}

test('identical in-flight GETs share one request and each caller can read the body', async () => {
  const c = counted('data');
  const f = dedupeFetch(c.fetcher);
  const all = Promise.all([f('https://x/a', { headers: { authorization: 'A' } }), f('https://x/a', { headers: { authorization: 'A' } })]);
  c.release();
  const [one, two] = await all;
  assert.equal(c.calls(), 1);
  assert.equal(await one.text(), 'data');
  assert.equal(await two.text(), 'data');
});

test('different url, header, method, signal or body are not shared', async () => {
  const c = counted(); const f = dedupeFetch(c.fetcher);
  const jobs = [f('https://x/a'), f('https://x/b'), f('https://x/a', { headers: { authorization: 'B' } }), f('https://x/a', { method: 'POST', body: '{}' }), f('https://x/a', { signal: new AbortController().signal })];
  c.release(); await Promise.all(jobs);
  assert.equal(c.calls(), 5);
});

test('a finished request is not reused', async () => {
  const c = counted(); const f = dedupeFetch(c.fetcher);
  c.release();
  await f('https://x/a'); await f('https://x/a');
  assert.equal(c.calls(), 2);
});

test('a failed request is not remembered', async () => {
  let n = 0;
  const f = dedupeFetch(async () => { n += 1; if (n === 1) throw new Error('down'); return new Response('ok'); });
  await assert.rejects(f('https://x/a'));
  assert.equal(await (await f('https://x/a')).text(), 'ok');
});
