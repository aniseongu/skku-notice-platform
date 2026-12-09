import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, describe, isNoise, routeName, sanitize, uaFamily } from '../src/error-report.ts';

const make = (over = {}) => {
  const sent = [];
  const reporter = createReporter({ enabled: true, version: 'abc1234', ua: 'Chrome 모바일', route: () => 'home', send: (p) => sent.push(p), ...over });
  return { sent, reporter };
};

test('sanitize drops url query and hash, masks emails, jwt and long tokens', () => {
  const out = sanitize('fail me@school.ac.kr at https://x.pages.dev/?notice=abc&q=한글#frag jwt eyJhbGciOi.eyJzdWIiOiIx.sig_1 key ' + 'a'.repeat(40), 500);
  assert.equal(out.includes('me@school'), false);
  assert.equal(out.includes('notice=abc'), false);
  assert.equal(out.includes('#frag'), false);
  assert.equal(out.includes('eyJ'), false);
  assert.equal(out.includes('aaaaaaaa'), false);
  assert.match(out, /https:\/\/x\.pages\.dev\//);
  assert.equal(sanitize('x '.repeat(200), 300).length, 300);
  assert.equal(sanitize(undefined, 10), '');
});

test('uaFamily keeps only the browser kind and mobile flag', () => {
  assert.equal(uaFamily('Mozilla/5.0 (Linux; Android 14) AppleWebKit Chrome/120 Mobile Safari/537 SamsungBrowser/24'), 'Samsung 모바일');
  assert.equal(uaFamily('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Whale/3.2'), 'Whale');
  assert.equal(uaFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 17) AppleWebKit Version/17 Mobile Safari/604'), 'Safari 모바일');
  assert.equal(uaFamily('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537'), 'Chrome');
  assert.equal(uaFamily('curl/8'), '기타');
});

test('routeName never carries notice ids or search text', () => {
  assert.equal(routeName('?notice=123&focus=questions'), 'notice');
  assert.equal(routeName('?view=settings&section=admin'), 'settings:admin');
  assert.equal(routeName('?view=saved&q=secret'), 'saved');
  assert.equal(routeName(''), 'home');
});

test('reports once per fingerprint and at most 10 per session', () => {
  const { sent, reporter } = make();
  const error = new Error('same');
  reporter.report('error', error);
  reporter.report('error', error);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].p_kind, sent[0].p_route, sent[0].p_version, sent[0].p_ua], ['error', 'home', 'abc1234', 'Chrome 모바일']);
  for (let i = 0; i < 20; i += 1) reporter.report('rejection', `other ${i}`);
  assert.equal(sent.length, 10);
});

test('disabled reporter, empty message and a throwing sender never throw', () => {
  const off = make({ enabled: false });
  off.reporter.report('error', 'x');
  assert.equal(off.sent.length, 0);
  const { reporter } = make({ send: () => { throw new Error('network'); } });
  assert.doesNotThrow(() => reporter.report('handled', 'x', 'refresh'));
  const empty = make();
  empty.reporter.report('error', '');
  assert.equal(empty.sent.length, 0);
});

test('handled label is prefixed and non-error values are described', () => {
  const { sent, reporter } = make();
  reporter.report('handled', new Error('boom'), 'refreshPush');
  assert.equal(sent[0].p_message, 'refreshPush: Error: boom');
  assert.deepEqual(describe({ a: 1 }), { message: 'non-error value', stack: null });
  assert.equal(describe('plain').message, 'plain');
});

test('noise is not sent and does not use up the session budget', () => {
  assert.equal(isNoise('ResizeObserver loop completed with undelivered notifications.', null), true);
  assert.equal(isNoise('Script error.', null), true);
  assert.equal(isNoise('TypeError: x', 'at a (chrome-extension://abc/c.js:1:1)'), true);
  assert.equal(isNoise('TypeError: x', 'at a (https://site/app.js:1:1)'), false);
  const { sent, reporter } = make();
  for (let i = 0; i < 30; i += 1) reporter.report('error', 'ResizeObserver loop limit exceeded');
  assert.equal(sent.length, 0);
  reporter.report('error', 'real');
  assert.equal(sent.length, 1);
});

test('objects are never serialized whole; relative query strings and extension urls are masked', () => {
  const secret = { name: 'ApiError', code: 'E1', message: 'bad', body: { email: 'me@x.kr', text: '비밀 글' } };
  const out = describe(secret).message;
  assert.equal(out, 'ApiError: E1: bad');
  assert.equal(describe({ body: 'private' }).message, 'non-error value');
  assert.equal(sanitize('at /view/page?notice=1&q=abc#x here', 100).includes('notice=1'), false);
  assert.match(sanitize('at /view/page?notice=1', 100), /\/view\/page/);
  assert.equal(sanitize('moz-extension://abc/x.js:1 chrome-extension://def/y.js', 100).includes('extension://'), false);
  assert.equal(sanitize('x'.repeat(100000), 300).length <= 300, true);
});

test('the same error reported as react and then as window error is sent once', () => {
  const { sent, reporter } = make();
  const error = new Error('dup');
  reporter.report('react', error);
  reporter.report('error', error);
  assert.equal(sent.length, 1);
});

test('routeName drops unknown view values from the link', () => {
  assert.equal(routeName('?view=hello%20world123'), 'home');
  assert.equal(routeName('?view=settings&section=a%40b.com'), 'settings');
});
