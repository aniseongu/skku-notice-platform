import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLUB_INTENT_TTL, clearClubIntent, readClubHome, readClubIntent, writeClubHome, writeClubIntent } from '../src/club-intent.ts';

const store = () => { const map = new Map(); return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), map }; };

test('로그인 전의 뜻은 30분 안에서만 잇는다', () => {
  const s = store();
  writeClubIntent(undefined, 1000, s);
  assert.ok(readClubIntent('a', 1000 + CLUB_INTENT_TTL, s));
  assert.equal(readClubIntent('a', 1001 + CLUB_INTENT_TTL, s), null);
  assert.equal(s.map.size, 0);
});

test('계정에 붙은 뜻은 그 계정만 잇고, 다른 계정이 보면 버린다', () => {
  const s = store();
  writeClubIntent('a', 1000, s);
  assert.ok(readClubIntent('a', 1000 + 10 * CLUB_INTENT_TTL, s));
  assert.equal(readClubIntent('b', 1001, s), null);
  assert.equal(readClubIntent('a', 1002, s), null);
});

test('지우면 없고, 저장소가 막혀도 던지지 않는다', () => {
  const s = store();
  writeClubIntent('a', 1, s); clearClubIntent(s);
  assert.equal(readClubIntent('a', 2, s), null);
  const broken = { getItem() { throw new Error(); }, setItem() { throw new Error(); }, removeItem() { throw new Error(); } };
  writeClubIntent('a', 1, broken); clearClubIntent(broken);
  assert.equal(readClubIntent('a', 2, broken), null);
});

test('탭을 닫아도 남는 뜻은 계정마다 따로다', () => {
  const s = store();
  writeClubHome('a', 'only', s);
  assert.equal(readClubHome('a', s), 'only');
  assert.equal(readClubHome('b', s), null);
  writeClubHome('a', 'left', s);
  assert.equal(readClubHome('a', s), 'left');
});
