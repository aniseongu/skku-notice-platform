import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_BOUNCE, MAX_PULL, bouncePeak, isIos, rubber, unrubber } from '../src/bottom-bounce.ts';

test('the pull follows with resistance and never passes the limit', () => {
  assert.equal(rubber(-10), 0);
  assert.equal(rubber(0), 0);
  let before = 0;
  for (const distance of [10, 50, 100, 300, 1000, 100000]) {
    const offset = rubber(distance);
    assert.ok(offset > before && offset < distance && offset < MAX_PULL);
    before = offset;
  }
});

test('catching a returning pull continues from the same place', () => {
  for (const offset of [0, 5, 30, 50]) assert.ok(Math.abs(rubber(unrubber(offset)) - offset) < 1e-9);
});

test('iPhone and iPad are left to the system bounce', () => {
  assert.ok(isIos('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', 'iPhone', 5));
  assert.ok(isIos('Mozilla/5.0 (Macintosh)', 'MacIntel', 5));
  assert.ok(!isIos('Mozilla/5.0 (Macintosh)', 'MacIntel', 0));
  assert.ok(!isIos('Mozilla/5.0 (Linux; Android 15; SM-S948N)', 'Linux armv81', 5));
});

test('a momentum hit bounces with its speed, and a slow one not at all', () => {
  assert.equal(bouncePeak(0), 0);
  assert.equal(bouncePeak(0.3), 0);
  assert.ok(bouncePeak(0.4) <= 1.001);
  assert.ok(bouncePeak(1) > bouncePeak(0.6));
  assert.equal(bouncePeak(50), MAX_BOUNCE);
});
