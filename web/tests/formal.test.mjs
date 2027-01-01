import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formal } from '../src/formal.ts';

// 서버 알림(src/skku_notice/formal.py)도 같은 사례로 시험한다.
const cases = JSON.parse(readFileSync(new URL('../../tests/fixtures/formal-cases.json', import.meta.url)));
test('저장된 해요체 글을 합니다체로 바꾼다', () => { for (const [from, to] of cases.change) assert.equal(formal(from), to); });
test('물음·요청·이름씨·따옴표 안·뜻이 둘인 말은 그대로 둔다', () => { for (const text of cases.keep) assert.equal(formal(text), text); });
