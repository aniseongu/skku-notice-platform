import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import { mergeBodySnapshot } from '../src/body-cache.ts';
import { retryFeed } from '../src/load-recovery.ts';

const source = readFileSync(new URL('../src/app-controller.ts', import.meta.url), 'utf8');
const methods = ['  async refresh(', '  body(', '  abortBodies(', '  retryBody('].map((start) =>
  source.slice(source.indexOf(start), source.indexOf('\n  }', source.indexOf(start)) + 4));
const timeout = source.slice(source.indexOf('function withTimeout'));
const script = new vm.Script(stripTypeScriptTypes(`${timeout}\n(class AppController { static FIRST_LIST_LIMIT_MS = 20_000; ${methods.join('\n')} })`));

const notice = { id: 'coop-1', source_id: 'coop', article_no: '1' };
const newBody = { id: notice.id, body: '새 본문' };

function setup({ owner = null, cached = null } = {}) {
  const requests = [], writes = [];
  const Controller = script.runInNewContext({ isRestricted: () => false, restriction: { probe() {}, blocked: () => false },
    fetchBody: (_notice, signal, publish) => new Promise((resolve) => requests.push({ generation: app.generatedAt, resolve, signal, publish })),
    authClient: null, mergeBodySnapshot, retryFeed,
    loadBodyCache: () => typeof cached === 'function' ? cached() : Promise.resolve(cached),
    saveBodyCache: (_owner, _notice, body, current) => { if (current()) writes.push(body); return Promise.resolve(); },
    fetchJson: async () => ({ generated_at: 'new', notices: [notice], sources: [] }),
    isExpired: () => false,
    PAUSED_SOURCES: new Set(),
    remember() {},
    console,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  const app = Object.assign(new Controller(), {
    authUserId: owner, bodies: new Map(), bodyAborts: new Map(), subscriptionsEpoch: 0, feedSeq: 0, generatedAt: 'old', board: 'all',
    hasCoop: () => true, clubSourceIds: () => [], clubTabShown: () => false, syncStates() {}, tab: () => 'saved', requestUpdate() {},
  });
  return { app, requests, writes };
}

test('a stale body response clears its loading entry and triggers one request for the current generation', async () => {
  const { app, requests } = setup();
  assert.equal(app.body(notice), 'loading');
  app.generatedAt = 'new';
  app.requestUpdate = () => app.body(notice);
  requests[0].resolve({ body: '이전 본문' });
  await setImmediate();
  assert.equal(app.body(notice), 'loading');
  assert.deepEqual(requests.map(({ generation }) => generation), ['old', 'new']);
  requests[1].resolve(newBody);
  await setImmediate();
  assert.equal(app.body(notice), newBody);
  assert.equal(requests.length, 2);
});

test('refresh publishes the new body cache generation before updating the notice list', async () => {
  const { app, requests } = setup();
  app.body(notice);
  Object.defineProperty(app, 'notices', { set: () => app.body(notice) });
  await app.refresh();
  assert.deepEqual(requests.map(({ generation }) => generation), ['old', 'new']);
  requests[0].resolve({ body: '이전 본문' });
  await setImmediate();
  assert.equal(app.body(notice), 'loading');
  assert.equal(requests.length, 2);
  requests[1].resolve(newBody);
  await setImmediate();
  assert.equal(app.body(notice), newBody);
});

test('a stalled body request becomes retryable after 20 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, requests } = setup();
  assert.equal(app.body(notice), 'loading');
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(app.body(notice), null);
  app.bodies.delete(notice.id);
  assert.equal(app.body(notice), 'loading');
  requests[1].resolve(newBody);
  await setImmediate();
  assert.equal(app.body(notice), newBody);
  requests[0].resolve({ body: '시간이 지난 본문' });
  await setImmediate();
  assert.equal(app.body(notice), newBody);
});

test('timeout aborts the stalled request and retry sends one new request while the old result is ignored', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, requests } = setup();
  assert.equal(app.body(notice), 'loading');
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(app.body(notice), null);
  app.retryBody(notice);
  assert.equal(app.body(notice), 'loading');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].signal.aborted, false);
  // 재시도 중에 다시 눌러도 이전 요청은 끊기고 새 요청 한 개만 남는다.
  app.retryBody(notice);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(app.body(notice), 'loading');
  assert.equal(requests.length, 3);
  requests[1].resolve({ body: '끊긴 요청의 본문' });
  await setImmediate();
  assert.equal(app.body(notice), 'loading');
  requests[2].resolve(newBody);
  await setImmediate();
  assert.equal(app.body(notice), newBody);
});

test('a late response after an account switch is discarded and the request is aborted', async () => {
  const { app, requests } = setup();
  assert.equal(app.body(notice), 'loading');
  app.abortBodies();
  app.subscriptionsEpoch++;
  app.bodies.clear();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ body: '이전 계정 본문' });
  await setImmediate();
  assert.equal(app.bodies.has(notice.id), false);
});


test('the core body paints while OCR is pending and its later enrichment replaces the partial body', async () => {
  const { app, requests, writes } = setup({ owner: 'a' });
  app.body(notice);
  const core = { ...newBody, ocr_text: [] };
  requests[0].publish(core);
  assert.equal(app.body(notice), core);
  const enriched = { ...core, ocr_text: ['late OCR'] };
  requests[0].resolve(enriched); await setImmediate();
  assert.equal(app.body(notice), enriched);
  assert.equal(writes.at(-1), enriched);
  assert.equal(requests.length, 1);
});

test('a persisted body paints before the network response and the live result refreshes it', async () => {
  const old = { ...newBody, body: 'cached' };
  const { app, requests, writes } = setup({ owner: 'a', cached: old });
  assert.equal(app.body(notice), 'loading');
  await setImmediate();
  assert.equal(app.body(notice), old);
  requests[0].resolve(newBody); await setImmediate();
  assert.equal(app.body(notice), newBody);
  assert.equal(writes.at(-1), newBody);
});

test('a delayed IndexedDB result cannot replace a newer partial network body', async () => {
  let release;
  const { app, requests } = setup({ owner: 'a', cached: () => new Promise(resolve => { release = resolve; }) });
  app.body(notice);
  requests[0].publish(newBody);
  release({ ...newBody, body: 'old disk cache' }); await setImmediate();
  assert.equal(app.body(notice), newBody);
  requests[0].resolve(newBody); await setImmediate();
});

test('an account switch discards both a delayed cache restore and a late partial body', async () => {
  let release;
  const { app, requests, writes } = setup({ owner: 'a', cached: () => new Promise(resolve => { release = resolve; }) });
  app.body(notice);
  app.abortBodies(); app.subscriptionsEpoch++; app.authUserId = 'b'; app.bodies.clear();
  release(newBody); requests[0].publish(newBody); requests[0].resolve(newBody); await setImmediate();
  assert.equal(app.bodies.has(notice.id), false);
  assert.equal(writes.length, 0);
});

test('an OCR timeout preserves the original body already on screen', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, requests } = setup({ owner: 'a' });
  app.body(notice); requests[0].publish(newBody);
  t.mock.timers.tick(20_000); await setImmediate();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(app.body(notice), newBody);
});


test('an older server response cannot replace a newer persisted snapshot on screen or on disk', async () => {
  const newest = { ...newBody, fetched_at: '2026-12-12T02:00:00Z' };
  const stale = { ...newBody, body: 'stale server', fetched_at: '2026-12-12T01:00:00Z' };
  const { app, requests, writes } = setup({ owner: 'a', cached: newest });
  app.body(notice); await setImmediate();
  requests[0].publish(stale);
  assert.equal(app.body(notice), newest);
  requests[0].resolve(stale); await setImmediate();
  assert.equal(app.body(notice), newest);
  assert.equal(writes.at(-1), newest);
});

test('partial responses never erase stored OCR for the same snapshot and are not persisted', async () => {
  const complete = { ...newBody, fetched_at: '2026-12-12T02:00:00Z', ocr_text: ['cached OCR'] };
  const partial = { ...complete, ocr_text: [] };
  const { app, requests, writes } = setup({ owner: 'a', cached: complete });
  app.body(notice); await setImmediate(); requests[0].publish(partial);
  assert.deepEqual(app.body(notice).ocr_text, ['cached OCR']);
  assert.equal(writes.length, 0);
  requests[0].resolve(partial); await setImmediate();
  assert.deepEqual(app.body(notice).ocr_text, ['cached OCR']);
  assert.deepEqual(writes.at(-1).ocr_text, ['cached OCR']);
});

test('a newer disk snapshot may arrive after the older final response but never after retry', async () => {
  for (const retried of [false, true]) {
    let release;
    const newest = { ...newBody, body: 'newest disk', fetched_at: '2026-12-12T03:00:00Z' };
    const stale = { ...newBody, body: 'old server', fetched_at: '2026-12-12T02:00:00Z' };
    const { app, requests } = setup({ owner: 'a', cached: () => new Promise(resolve => { release = resolve; }) });
    app.body(notice); requests[0].resolve(stale); await setImmediate();
    assert.equal(app.body(notice), stale);
    if (retried) app.retryBody(notice);
    release(newest); await setImmediate();
    assert.equal(app.bodies.get(notice.id), retried ? undefined : newest);
  }
});

test('a changed notice refreshes its body even when the oldest board timestamp is frozen', async () => {
  const { app, requests } = setup();
  const changed = { ...notice, changed_at: '2026-12-14T03:00:00Z' };
  app.body(notice);
  requests[0].resolve({ body: '이전 본문' });
  await setImmediate();
  assert.equal(app.body(changed), 'loading');
  requests[1].resolve(newBody);
  await setImmediate();
  assert.equal(app.body(changed), newBody);
  assert.equal(requests.length, 2);
});

test('an old in-flight body cannot publish after an individual edit', async () => {
  const { app, requests } = setup();
  const changed = { ...notice, changed_at: '2026-12-14T03:00:00Z' };
  app.body(notice);
  app.body(changed);
  assert.equal(requests[0].signal.aborted, true);
  requests[0].publish({ body: '이전 본문' });
  requests[0].resolve({ body: '이전 본문' });
  await setImmediate();
  assert.equal(app.body(changed), 'loading');
  requests[1].resolve(newBody);
  await setImmediate();
  assert.equal(app.body(changed), newBody);
});

test('a live link stays readable while verifying an edited notice, but a known old version never replaces it', async () => {
  const { app, requests } = setup();
  app.deepNotice = { notice, body: newBody };
  const revision = { ...notice, changed_at: '2026-12-14T00:00:00Z' };
  assert.equal(app.body(revision), newBody);
  requests[0].resolve(newBody);
  await setImmediate();
  const next = { ...notice, changed_at: '2026-12-14T00:10:00Z' };
  assert.equal(app.body(next), 'loading');
  assert.equal(app.body(next), 'loading');
  requests[1].resolve({ body: '수정됨' });
  await setImmediate();
  assert.equal(app.body(next).body, '수정됨');
});
